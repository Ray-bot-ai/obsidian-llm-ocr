/*
 * 大模型 OCR·难字转录 —— Obsidian 插件
 *
 * 用视觉大语言模型转录难以识别的 PDF / 图片（竖排、异体、模糊、手写），结果写入伴生 md。
 * 关键设计（与「伴生译文·整篇翻译」一脉相承）：
 *   - 按「每次请求页数」分批（默认 1 页/次）防止模型把多页合并压缩；
 *   - 可并发加速，结果按页序回填不乱；
 *   - 提示词模板可新建 / 编辑 / 删除 / 切换 / 保存；
 *   - PDF 用 Obsidian 内置的 window.pdfjsLib 渲染成图，不额外打包；
 *   - 绝不改动原文件，只新建伴生 md；伴生已存在弹窗确认再覆盖。
 * 与本地 Apple Vision OCR（vision-ocr 插件）互补：那个管批量、这个啃硬骨头。
 */

import {
  App, Modal, Notice, Plugin, PluginSettingTab, Setting, TFile, requestUrl,
} from "obsidian";

declare global {
  interface Window { pdfjsLib: any; moment: any; }
}

/* ============================ 视觉供应商 ============================ */

type ProviderKind = "anthropic" | "openai";
interface ProviderDef { label: string; kind: ProviderKind; baseUrl: string; defaultModel: string; editableBaseUrl?: boolean; }

// 只列支持图片输入(视觉)的供应商。DeepSeek 无强视觉，未列。
const PROVIDERS: Record<string, ProviderDef> = {
  Claude:   { label: "Claude (Anthropic)", kind: "anthropic", baseUrl: "https://api.anthropic.com", defaultModel: "claude-sonnet-4-6" },
  OpenAI:   { label: "OpenAI",             kind: "openai",    baseUrl: "https://api.openai.com/v1", defaultModel: "gpt-4o-mini" },
  Qwen:     { label: "通义千问 Qwen-VL",    kind: "openai",    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", defaultModel: "qwen-vl-plus" },
  GLM:      { label: "智谱 GLM-V",          kind: "openai",    baseUrl: "https://open.bigmodel.cn/api/paas/v4", defaultModel: "glm-4v-plus" },
  Kimi:     { label: "Kimi (Moonshot) 视觉", kind: "openai",   baseUrl: "https://api.moonshot.cn/v1", defaultModel: "moonshot-v1-32k-vision-preview" },
  Custom:   { label: "自定义 OpenAI 兼容端点", kind: "openai",  baseUrl: "", defaultModel: "", editableBaseUrl: true },
};

/* ============================ 默认提示词 ============================ */

const DEFAULT_TEMPLATE_NAME = "默认（古籍/档案·一字不差）";
const DEFAULT_TEMPLATE_BODY =
`你是精准的古籍/档案 OCR 引擎。请把图片中的文字【一字不差】地转录出来。

要求：
1. 完整转录，不得概括、省略、跳过或改写；不要翻译、不要解释、不要评论，只输出文字本身。
2. 保持原有的段落与换行；竖排文本按【从右到左、从上到下】的阅读顺序转为横排输出。
3. 难以辨认的字用「□」占位，一个字一个□；切勿臆造，也不要用意思相近的字替代。
4. 繁体字、异体字、俗字保持原样，不要转成简体，也不要"规范化"。
5. 表格尽量用 Markdown 表格还原；印章、批注、页边小字可用「（印：…）」「（批：…）」标注。
6. 不要输出"以下是识别结果"之类的话，也不要加代码围栏(\`\`\`)。`;

/* ============================ 设置 ============================ */

interface Template { name: string; body: string; }
interface OcrSettings {
  provider: string;
  keys: Record<string, string>;
  models: Record<string, string>;
  customBaseUrl: string;
  pagesPerRequest: number;   // 每次请求塞几页(防压缩)
  concurrency: number;       // 并发批数
  renderScale: number;       // PDF 渲染清晰度
  maxTokens: number;
  disableThinking: boolean;  // 关闭"思考型"模型的推理链(enable_thinking:false)，OCR 提速关键
  suffix: string;            // 伴生文件后缀
  templates: Template[];
  activeTemplate: string;
}

const DEFAULT_SETTINGS: OcrSettings = {
  provider: "Qwen",
  keys: {},
  models: {},
  customBaseUrl: "",
  pagesPerRequest: 1,
  concurrency: 3,
  renderScale: 2,
  maxTokens: 8000,
  disableThinking: true,
  suffix: "OCR",
  templates: [{ name: DEFAULT_TEMPLATE_NAME, body: DEFAULT_TEMPLATE_BODY }],
  activeTemplate: DEFAULT_TEMPLATE_NAME,
};

/* ============================ 工具函数 ============================ */

function arrayBufferToBase64(buf: ArrayBuffer): string {
  let binary = "";
  const bytes = new Uint8Array(buf);
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk) as any);
  }
  return btoa(binary);
}

function mimeOf(ext: string): string {
  const e = ext.toLowerCase();
  if (e === "jpg" || e === "jpeg") return "image/jpeg";
  if (e === "webp") return "image/webp";
  if (e === "gif") return "image/gif";
  return "image/png";
}

// 解析 "1-5,8,10-12" → [1,2,3,4,5,8,10,11,12]，限制在 1..total
function parsePageRange(str: string, total: number): number[] {
  const s = (str || "").trim();
  if (!s) return Array.from({ length: total }, (_, i) => i + 1);
  const set = new Set<number>();
  for (const part of s.split(/[,，]/)) {
    const m = part.trim().match(/^(\d+)\s*[-–~]\s*(\d+)$/);
    if (m) {
      let a = parseInt(m[1]), b = parseInt(m[2]);
      if (a > b) [a, b] = [b, a];
      for (let i = a; i <= b; i++) if (i >= 1 && i <= total) set.add(i);
    } else if (/^\d+$/.test(part.trim())) {
      const i = parseInt(part.trim());
      if (i >= 1 && i <= total) set.add(i);
    }
  }
  return Array.from(set).sort((a, b) => a - b);
}

// 并发池：结果按下标回填(保证顺序)；任一失败停止派发并抛"第几批失败"。
async function runPool<T, R>(
  items: T[], concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  onDone: (completed: number) => void,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0, completed = 0;
  let failure: { i: number; e: any } | null = null;
  const runner = async () => {
    while (true) {
      if (failure) return;
      const i = next++;
      if (i >= items.length) return;
      try { results[i] = await worker(items[i], i); }
      catch (e) { if (!failure) failure = { i, e }; return; }
      completed++;
      onDone(completed);
    }
  };
  const n = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: n }, () => runner()));
  if (failure) throw failure.e;
  return results;
}

interface PageImage { page: number; data: string; mime: string; } // data = 纯 base64

const PAGE_SEP = "@@@PAGE@@@";

/* ============================ 插件主体 ============================ */

export default class OcrPlugin extends Plugin {
  settings: OcrSettings;
  private running = false;

  async onload() {
    await this.loadSettings();
    this.addRibbonIcon("scan-text", "大模型 OCR：转录当前 PDF/图片", () => this.runActive());
    this.addCommand({
      id: "ocr-active-file",
      name: "大模型 OCR 当前 PDF/图片 → 写入 md",
      callback: () => this.runActive(),
    });
    this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => {
      if (file instanceof TFile && this.isSupported(file)) {
        menu.addItem((i) => i.setTitle("大模型 OCR 转录为 md").setIcon("scan-text").onClick(() => this.runOCR(file)));
      }
    }));
    this.addSettingTab(new OcrSettingTab(this.app, this));
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    if (!this.settings.templates?.length) {
      this.settings.templates = [{ name: DEFAULT_TEMPLATE_NAME, body: DEFAULT_TEMPLATE_BODY }];
      this.settings.activeTemplate = DEFAULT_TEMPLATE_NAME;
    }
  }
  async saveSettings() { await this.saveData(this.settings); }

  private isSupported(f: TFile): boolean {
    const e = f.extension.toLowerCase();
    return e === "pdf" || ["png", "jpg", "jpeg", "webp", "gif"].includes(e);
  }

  private runActive() {
    const f = this.app.workspace.getActiveFile();
    if (!f || !this.isSupported(f)) { new Notice("请先打开一个 PDF 或图片文件（png/jpg/webp）"); return; }
    this.runOCR(f);
  }

  /* ---------- 主流程 ---------- */

  async runOCR(file: TFile) {
    if (this.running) { new Notice("已有一个 OCR 任务在跑，请等它结束"); return; }
    const { def, key } = this.currentProvider();
    if (!key) { new Notice(`请先在插件设置里填入 ${def.label} 的 API Key`); return; }

    // 1) 准备页图
    let images: PageImage[];
    try {
      images = await this.loadPageImages(file);
    } catch (e: any) {
      new Notice("读取/渲染失败：" + (e?.message || e), 8000);
      return;
    }
    if (!images.length) { new Notice("没有可 OCR 的页面"); return; }

    // 2) 目标伴生文件
    const suffix = (this.settings.suffix || "OCR").trim();
    const targetPath = file.path.replace(/\.[^.]+$/i, `.${suffix}.md`);
    const existing = this.app.vault.getAbstractFileByPath(targetPath);
    if (existing instanceof TFile) {
      const ok = await confirmModal(this.app, `伴生文件已存在：\n${targetPath}\n\n覆盖它吗？（不动原文件，只覆盖这个 OCR 文件）`);
      if (!ok) { new Notice("已取消"); return; }
    }

    // 3) 按每次请求页数分批
    const per = Math.max(1, this.settings.pagesPerRequest);
    const batches: PageImage[][] = [];
    for (let i = 0; i < images.length; i += per) batches.push(images.slice(i, i + per));

    const sys = this.activeTemplateBody();
    const conc = Math.max(1, this.settings.concurrency);
    this.running = true;
    const notice = new Notice(`OCR 中… 0/${batches.length} 批`, 0);

    let pageTexts: Record<number, string> = {};
    try {
      const results = await runPool(
        batches, conc,
        (batch) => this.ocrBatch(sys, batch),
        (done) => notice.setMessage(`OCR 中… ${done}/${batches.length} 批完成（并发 ${conc}，${def.label}）`),
      );
      results.forEach((r) => Object.assign(pageTexts, r));
    } catch (e: any) {
      notice.hide(); this.running = false;
      new Notice("OCR 中断：" + (e?.message || String(e)), 10000);
      return;
    }

    // 4) 组装 md
    const finalText = this.assemble(file, def, images, pageTexts);
    let result = this.app.vault.getAbstractFileByPath(targetPath);
    if (result instanceof TFile) await this.app.vault.modify(result, finalText);
    else result = await this.app.vault.create(targetPath, finalText);

    notice.hide(); this.running = false;
    new Notice(`完成：${targetPath}`, 6000);
    if (result instanceof TFile) await this.app.workspace.getLeaf(true).openFile(result);
  }

  /* ---------- 读图 / 渲染 PDF ---------- */

  private async loadPageImages(file: TFile): Promise<PageImage[]> {
    const ext = file.extension.toLowerCase();
    if (ext !== "pdf") {
      const buf = await this.app.vault.readBinary(file);
      return [{ page: 1, data: arrayBufferToBase64(buf), mime: mimeOf(ext) }];
    }
    // PDF：用 Obsidian 内置 pdfjsLib 渲染
    if (!window.pdfjsLib?.getDocument) throw new Error("找不到 Obsidian 内置 pdf.js（window.pdfjsLib）。请确认 Obsidian 版本较新，或先打开一次任意 PDF。");
    const buf = await this.app.vault.readBinary(file);
    const doc = await window.pdfjsLib.getDocument({ data: new Uint8Array(buf) }).promise;
    const total = doc.numPages;

    const rangeStr = await promptModal(this.app, `这个 PDF 共 ${total} 页。要 OCR 哪些页？（默认全部，可填如 1-5 或 1-5,8,10-12；先拿几页试更稳）`, `1-${total}`);
    if (rangeStr === null) throw new Error("已取消");
    const pages = parsePageRange(rangeStr, total);
    if (!pages.length) throw new Error("页码范围为空");

    const scale = this.settings.renderScale;
    const rnotice = new Notice(`渲染 PDF… 0/${pages.length} 页`, 0);
    const out: PageImage[] = [];
    try {
      for (let idx = 0; idx < pages.length; idx++) {
        const n = pages[idx];
        rnotice.setMessage(`渲染 PDF… ${idx + 1}/${pages.length} 页（第 ${n} 页）`);
        const b64 = await this.renderPdfPage(doc, n, scale);
        out.push({ page: n, data: b64, mime: "image/png" });
      }
    } finally {
      rnotice.hide();
      doc.cleanup?.();
    }
    return out;
  }

  private async renderPdfPage(doc: any, n: number, scale: number): Promise<string> {
    const page = await doc.getPage(n);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const ctx = canvas.getContext("2d");
    await page.render({ canvasContext: ctx, viewport }).promise;
    const dataUrl = canvas.toDataURL("image/png");
    // 释放
    canvas.width = 0; canvas.height = 0;
    page.cleanup?.();
    return dataUrl.slice(dataUrl.indexOf(",") + 1);
  }

  /* ---------- 一批(1..N页)的 OCR ---------- */

  private async ocrBatch(sys: string, batch: PageImage[]): Promise<Record<number, string>> {
    const multi = batch.length > 1;
    const userText = multi
      ? `共 ${batch.length} 张图，请按顺序逐张【完整】转录。每一张图的转录之前，单独用一行 ${PAGE_SEP} 作为分隔（第一张前也要）。`
      : `请转录这张图片。`;
    let text: string;
    try {
      text = await this.callVision(sys, userText, batch);
    } catch (e: any) {
      const first = batch[0]?.page, last = batch[batch.length - 1]?.page;
      throw new Error(`第 ${first}${last !== first ? `–${last}` : ""} 页失败：${e?.message || e}`);
    }
    const map: Record<number, string> = {};
    if (!multi) { map[batch[0].page] = text.trim(); return map; }
    // 多页：按分隔符切分
    const parts = text.split(new RegExp(`^\\s*${PAGE_SEP}\\s*$`, "m")).map((x) => x.trim()).filter((x) => x.length);
    if (parts.length === batch.length) {
      batch.forEach((p, i) => { map[p.page] = parts[i]; });
    } else {
      // 切分数量对不上：整段挂到该批首页，避免丢内容
      map[batch[0].page] = `（本批 ${batch.length} 页分隔异常，整段返回）\n\n` + text.trim();
    }
    return map;
  }

  /* ---------- 组装输出 ---------- */

  private assemble(file: TFile, def: ProviderDef, images: PageImage[], pageTexts: Record<number, string>): string {
    const model = (this.settings.models[this.settings.provider] || "").trim() || def.defaultModel;
    const now = window.moment ? window.moment().format("YYYY-MM-DD HH:mm") : new Date().toISOString();
    const isPdf = file.extension.toLowerCase() === "pdf";
    const head = [
      "---",
      `OCR来源: "[[${file.name}]]"`,
      `OCR引擎: ${def.label} / ${model}`,
      `提示词模板: ${this.settings.activeTemplate}`,
      `渲染清晰度: ${this.settings.renderScale}`,
      `OCR时间: ${now}`,
      "---",
      "",
      `> [!warning] 大模型 OCR 结果，可能有误，务必与原件核对。来源：[[${file.name}]]`,
      "",
    ];
    const parts: string[] = [head.join("\n")];
    if (isPdf) {
      for (const img of images) {
        parts.push(`\n## 第 ${img.page} 页\n`);
        parts.push((pageTexts[img.page] ?? "（无内容）").trim());
      }
    } else {
      parts.push("\n" + (pageTexts[1] ?? "（无内容）").trim());
    }
    return parts.join("\n") + "\n";
  }

  /* ---------- 视觉 LLM 调用 ---------- */

  private currentProvider() {
    const pid = this.settings.provider;
    const def = PROVIDERS[pid] || PROVIDERS["Qwen"];
    const key = (this.settings.keys[pid] || "").trim();
    const model = (this.settings.models[pid] || "").trim() || def.defaultModel;
    const baseUrl = def.editableBaseUrl
      ? (this.settings.customBaseUrl || "").trim().replace(/\/+$/, "")
      : def.baseUrl;
    return { def, key, model, baseUrl };
  }

  private async callVision(system: string, userText: string, images: PageImage[]): Promise<string> {
    const { def, key, model, baseUrl } = this.currentProvider();
    if (!key) throw new Error(`未填 ${def.label} 的 API Key`);
    if (def.editableBaseUrl && !baseUrl) throw new Error("未填自定义端点根地址");
    if (!model) throw new Error("未填模型名");

    if (def.kind === "anthropic") {
      const content: any[] = [{ type: "text", text: userText }];
      for (const im of images) content.push({ type: "image", source: { type: "base64", media_type: im.mime, data: im.data } });
      const res = await requestUrl({
        url: baseUrl + "/v1/messages",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": key,
          "anthropic-version": "2023-06-01",
          "anthropic-dangerous-direct-browser-access": "true",
        },
        body: JSON.stringify({ model, max_tokens: this.settings.maxTokens, system, messages: [{ role: "user", content }] }),
        throw: false,
      });
      if (res.status >= 400) throw new Error(this.errMsg(res));
      if (res.json?.stop_reason === "max_tokens") throw new Error("回复被 max_tokens 截断，请调大「单次回复上限」或把「每次请求页数」设为 1");
      return (res.json?.content || []).map((p: any) => p?.text || "").join("");
    }

    // OpenAI 兼容(含 Qwen-VL / GLM-V / Kimi 视觉)
    const content: any[] = [{ type: "text", text: userText }];
    for (const im of images) content.push({ type: "image_url", image_url: { url: `data:${im.mime};base64,${im.data}` } });
    const payload: any = {
      model, max_tokens: this.settings.maxTokens, temperature: 0.1,
      messages: [{ role: "system", content: system }, { role: "user", content }],
    };
    // 关掉"思考型"模型(如 qwen3 系)的推理链——OCR 是纯转录，思考只会拖慢、烧 token。
    if (this.settings.disableThinking) payload.enable_thinking = false;
    const res = await requestUrl({
      url: baseUrl + "/chat/completions",
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer " + key },
      body: JSON.stringify(payload),
      throw: false,
    });
    if (res.status >= 400) throw new Error(this.errMsg(res));
    const choice = res.json?.choices?.[0];
    const out = choice?.message?.content;
    if (!out) throw new Error("模型没有返回内容（可能该模型不支持图片，请换视觉模型）");
    if (choice?.finish_reason === "length") throw new Error("回复被 max_tokens 截断，请调大「单次回复上限」或把「每次请求页数」设为 1");
    return typeof out === "string" ? out : (Array.isArray(out) ? out.map((p: any) => p?.text || "").join("") : String(out));
  }

  private activeTemplateBody(): string {
    const t = this.settings.templates.find((x) => x.name === this.settings.activeTemplate);
    return (t?.body || DEFAULT_TEMPLATE_BODY).trim();
  }

  private errMsg(res: any): string {
    let detail = "";
    try { const j = res.json; detail = j?.error?.message || j?.message || JSON.stringify(j); }
    catch { detail = (res.text || "").slice(0, 300); }
    return `HTTP ${res.status}：${detail}`;
  }
}

/* ============================ 弹窗 ============================ */

function confirmModal(app: App, message: string): Promise<boolean> {
  return new Promise((resolve) => {
    const m = new Modal(app);
    m.contentEl.createEl("p", { text: message }).style.whiteSpace = "pre-wrap";
    const row = m.contentEl.createDiv({ cls: "modal-button-container" });
    const yes = row.createEl("button", { text: "覆盖", cls: "mod-warning" });
    const no = row.createEl("button", { text: "取消" });
    yes.onclick = () => { resolve(true); m.close(); };
    no.onclick = () => { resolve(false); m.close(); };
    m.onClose = () => resolve(false);
    m.open();
  });
}

function promptModal(app: App, label: string, def = ""): Promise<string | null> {
  return new Promise((resolve) => {
    const m = new Modal(app);
    m.contentEl.createEl("p", { text: label }).style.whiteSpace = "pre-wrap";
    const input = m.contentEl.createEl("input", { type: "text" });
    input.value = def; input.style.width = "100%";
    let done = false;
    const row = m.contentEl.createDiv({ cls: "modal-button-container" });
    const ok = row.createEl("button", { text: "确定", cls: "mod-cta" });
    const cancel = row.createEl("button", { text: "取消" });
    const finish = (v: string | null) => { if (done) return; done = true; resolve(v); m.close(); };
    ok.onclick = () => finish(input.value.trim());
    cancel.onclick = () => finish(null);
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") finish(input.value.trim()); });
    m.onClose = () => finish(null);
    m.open();
    input.focus(); input.select();
  });
}

/* ============================ 设置面板 ============================ */

class OcrSettingTab extends PluginSettingTab {
  plugin: OcrPlugin;
  constructor(app: App, plugin: OcrPlugin) { super(app, plugin); this.plugin = plugin; }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    const s = this.plugin.settings;

    containerEl.createEl("h3", { text: "视觉 AI 供应商" });
    new Setting(containerEl)
      .setName("供应商")
      .setDesc("必须是支持图片输入的视觉模型。Key 分别保存、只存本地。")
      .addDropdown((dd) => {
        for (const [id, def] of Object.entries(PROVIDERS)) dd.addOption(id, def.label);
        dd.setValue(s.provider).onChange(async (v) => { s.provider = v; await this.plugin.saveSettings(); this.display(); });
      });
    const def = PROVIDERS[s.provider];
    new Setting(containerEl).setName(`${def.label} · API Key`)
      .addText((t) => { t.inputEl.type = "password"; t.setPlaceholder("sk-...").setValue(s.keys[s.provider] || "")
        .onChange(async (v) => { s.keys[s.provider] = v.trim(); await this.plugin.saveSettings(); }); });
    new Setting(containerEl).setName(`${def.label} · 模型`)
      .setDesc(`留空用默认：${def.defaultModel || "（需自填）"}。必须是视觉模型；报错说模型不存在/不支持图片就来这里换。`)
      .addText((t) => t.setPlaceholder(def.defaultModel || "视觉模型名").setValue(s.models[s.provider] || "")
        .onChange(async (v) => { s.models[s.provider] = v.trim(); await this.plugin.saveSettings(); }));
    if (def.editableBaseUrl) {
      new Setting(containerEl).setName("自定义端点根地址").setDesc("如 https://xxx/v1，末尾不要带 /chat/completions")
        .addText((t) => t.setValue(s.customBaseUrl).onChange(async (v) => { s.customBaseUrl = v.trim(); await this.plugin.saveSettings(); }));
    }

    containerEl.createEl("h3", { text: "分批与渲染" });
    new Setting(containerEl).setName("每次请求页数")
      .setDesc("一次请求塞几页图。默认 1 最不容易被模型合并/压缩、准确率最高；调大更省请求次数但可能掉字。")
      .addSlider((sl) => sl.setLimits(1, 5, 1).setValue(s.pagesPerRequest).setDynamicTooltip()
        .onChange(async (v) => { s.pagesPerRequest = v; await this.plugin.saveSettings(); }));
    new Setting(containerEl).setName("并发批数")
      .setDesc("同时处理几批。越大越快，但太高会撞供应商限流(429)。建议 2–4，设 1 即顺序。结果始终按页序回填。")
      .addSlider((sl) => sl.setLimits(1, 8, 1).setValue(s.concurrency).setDynamicTooltip()
        .onChange(async (v) => { s.concurrency = v; await this.plugin.saveSettings(); }));
    new Setting(containerEl).setName("PDF 渲染清晰度 (scale)")
      .setDesc("PDF 转图的放大倍数。越高字越清、识别越准，但图更大更慢、更易撞图片大小上限。竖排小字建议 2–3。图片文件不受此项影响。")
      .addSlider((sl) => sl.setLimits(1, 4, 0.5).setValue(s.renderScale).setDynamicTooltip()
        .onChange(async (v) => { s.renderScale = v; await this.plugin.saveSettings(); }));
    new Setting(containerEl).setName("单次回复上限 (max_tokens)")
      .setDesc("每次请求最长输出。整页密字建议 ≥ 6000，太小会截断（插件会提示）。")
      .addSlider((sl) => sl.setLimits(2000, 16000, 1000).setValue(s.maxTokens).setDynamicTooltip()
        .onChange(async (v) => { s.maxTokens = v; await this.plugin.saveSettings(); }));
    new Setting(containerEl).setName("关闭模型思考（enable_thinking:false）")
      .setDesc("对「思考型」模型（如 qwen3 系）关掉推理链。OCR 是纯转录不需要思考，开启此项能大幅提速、省 token。若你的模型不认这个参数而报错，再关掉。仅对 OpenAI 兼容供应商生效。")
      .addToggle((tg) => tg.setValue(s.disableThinking)
        .onChange(async (v) => { s.disableThinking = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl).setName("伴生文件后缀")
      .setDesc("生成文件名为「原名.后缀.md」，同目录。默认 OCR → 某档案.OCR.md")
      .addText((t) => t.setValue(s.suffix).onChange(async (v) => { s.suffix = v.trim() || "OCR"; await this.plugin.saveSettings(); }));

    containerEl.createEl("h3", { text: "提示词模板" });
    containerEl.createEl("div", { cls: "setting-item-description",
      text: "默认模板：一字不差、竖排转横排、难字用□不臆造、繁异体保持原样。可新建自己的模板并保存、随时切换。" });
    new Setting(containerEl).setName("当前使用的模板")
      .addDropdown((dd) => { for (const t of s.templates) dd.addOption(t.name, t.name);
        dd.setValue(s.activeTemplate).onChange(async (v) => { s.activeTemplate = v; await this.plugin.saveSettings(); this.display(); }); })
      .addButton((b) => b.setButtonText("新建").onClick(async () => {
        const name = await promptModal(this.app, "新模板名字：", "我的模板");
        if (!name) return;
        if (s.templates.some((t) => t.name === name)) { new Notice("已有同名模板"); return; }
        s.templates.push({ name, body: DEFAULT_TEMPLATE_BODY }); s.activeTemplate = name;
        await this.plugin.saveSettings(); this.display();
      }))
      .addButton((b) => b.setButtonText("删除").setWarning().onClick(async () => {
        if (s.templates.length <= 1) { new Notice("至少保留一个模板"); return; }
        s.templates = s.templates.filter((t) => t.name !== s.activeTemplate);
        s.activeTemplate = s.templates[0].name; await this.plugin.saveSettings(); this.display();
      }));
    const active = s.templates.find((t) => t.name === s.activeTemplate) || s.templates[0];
    const ta = containerEl.createEl("textarea", { cls: "llmocr-template-editor" });
    ta.value = active.body; ta.rows = 16; ta.style.width = "100%"; ta.style.fontFamily = "var(--font-monospace)";
    ta.addEventListener("change", async () => { active.body = ta.value; await this.plugin.saveSettings(); new Notice("模板已保存"); });
    const restore = containerEl.createEl("button", { text: "恢复默认模板内容" });
    restore.onclick = async () => { active.body = DEFAULT_TEMPLATE_BODY; await this.plugin.saveSettings(); this.display(); new Notice("已恢复默认内容"); };
  }
}
