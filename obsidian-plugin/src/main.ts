import {
  App,
  FuzzySuggestModal,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  TFolder,
  normalizePath,
} from "obsidian";
import { CleanSession, SessionStatistics } from "./model";
import {
  SessionParseError,
  parseSession,
} from "./parser";
import { renderMarkdown } from "./renderer";

interface ReplaySettings {
  outputFolder: string;
  includeSourceComments: boolean;
  strict: boolean;
  autoOpenOutput: boolean;
  avoidOverwrite: boolean;
}

const DEFAULT_SETTINGS: ReplaySettings = {
  outputFolder: "",
  includeSourceComments: false,
  strict: false,
  autoOpenOutput: true,
  avoidOverwrite: true,
};

function isJsonl(file: TFile): boolean {
  return file.extension.toLowerCase() === "jsonl";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatRatio(value: number | null): string {
  return value === null ? "unknown" : `${(value * 100).toFixed(2)}%`;
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function validateVaultFolder(value: string): string {
  const normalized = normalizePath(value.trim()).replace(/^\/+|\/+$/g, "");
  if (normalized.length === 0) {
    return "";
  }
  const segments = normalized.split("/");
  if (segments.some((segment) => segment === ".." || segment === "." || segment.length === 0)) {
    throw new Error("Output folder must be a path inside the current Vault");
  }
  return normalized;
}

async function ensureFolder(app: App, folderPath: string): Promise<void> {
  if (folderPath.length === 0) {
    return;
  }
  let current = "";
  for (const segment of folderPath.split("/")) {
    current = current.length === 0 ? segment : `${current}/${segment}`;
    const existing = app.vault.getAbstractFileByPath(current);
    if (existing === null) {
      await app.vault.createFolder(current);
    } else if (!(existing instanceof TFolder)) {
      throw new Error(`Output path component is not a folder: ${current}`);
    }
  }
}

function sourceOutputName(sourceFile: TFile): string {
  return `${sourceFile.basename}.replay.md`;
}

class JsonlFileModal extends FuzzySuggestModal<TFile> {
  private readonly files: TFile[];
  private readonly onChoose: (file: TFile) => void;

  constructor(app: App, onChoose: (file: TFile) => void) {
    super(app);
    this.files = app.vault
      .getFiles()
      .filter((file) => isJsonl(file))
      .sort((first, second) => first.path.localeCompare(second.path));
    this.onChoose = onChoose;
    this.setPlaceholder("Choose a Codex JSONL session");
  }

  getItems(): TFile[] {
    return this.files;
  }

  getItemText(file: TFile): string {
    return file.path;
  }

  onChooseItem(file: TFile): void {
    this.onChoose(file);
  }
}

export default class CodexSessionReplayPlugin extends Plugin {
  settings: ReplaySettings = { ...DEFAULT_SETTINGS };

  async onload(): Promise<void> {
    await this.loadSettings();
    this.addSettingTab(new ReplaySettingTab(this.app, this));

    this.addCommand({
      id: "export-session",
      name: "Export JSONL session",
      callback: () => {
        this.openFileChooser();
      },
    });

    this.addCommand({
      id: "export-active-session",
      name: "Export active JSONL session",
      checkCallback: (checking) => {
        const activeFile = this.app.workspace.getActiveFile();
        if (activeFile === null || !isJsonl(activeFile)) {
          return false;
        }
        if (!checking) {
          void this.exportSession(activeFile);
        }
        return true;
      },
    });

    this.addRibbonIcon("file-output", "Export Codex JSONL session", () => {
      this.openFileChooser();
    });
  }

  async loadSettings(): Promise<void> {
    const saved = (await this.loadData()) as Partial<ReplaySettings> | null;
    this.settings = { ...DEFAULT_SETTINGS, ...(saved ?? {}) };
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  private openFileChooser(): void {
    const fileCount = this.app.vault.getFiles().filter((file) => isJsonl(file)).length;
    if (fileCount === 0) {
      new Notice("No .jsonl files were found in the current Vault.");
      return;
    }
    new JsonlFileModal(this.app, (file) => {
      void this.exportSession(file);
    }).open();
  }

  private async exportSession(sourceFile: TFile): Promise<void> {
    try {
      const raw = await this.app.vault.read(sourceFile);
      const session = parseSession(raw, sourceFile.path);
      if (this.settings.strict && session.strictErrors.length > 0) {
        throw new Error(
          `Strict mode rejected the session: ${session.strictErrors.join("; ")}`,
        );
      }

      const markdown = renderMarkdown(session, this.settings.includeSourceComments);
      const outputPath = await this.writeOutput(sourceFile, markdown);
      this.updateOutputStatistics(session.statistics, markdown);

      if (this.settings.autoOpenOutput) {
        const outputFile = this.app.vault.getAbstractFileByPath(outputPath);
        if (outputFile instanceof TFile) {
          await this.app.workspace.getLeaf(false).openFile(outputFile);
        }
      }

      this.showSuccess(outputPath, session);
    } catch (error) {
      if (error instanceof SessionParseError) {
        new Notice(`Codex Session Replay failed: ${error.message}`, 12000);
      } else {
        console.error("Codex Session Replay failed", error);
        new Notice(`Codex Session Replay failed: ${errorMessage(error)}`, 12000);
      }
    }
  }

  private async writeOutput(sourceFile: TFile, markdown: string): Promise<string> {
    const configuredFolder = validateVaultFolder(this.settings.outputFolder);
    const folder = configuredFolder.length > 0 ? configuredFolder : sourceFile.parent?.path ?? "";
    await ensureFolder(this.app, folder);

    const baseName = sourceOutputName(sourceFile);
    const firstPath = normalizePath(folder.length === 0 ? baseName : `${folder}/${baseName}`);
    let outputPath = firstPath;
    if (this.settings.avoidOverwrite) {
      let index = 1;
      while (this.app.vault.getAbstractFileByPath(outputPath) !== null) {
        outputPath = normalizePath(
          folder.length === 0
            ? `${sourceFile.basename}.replay-${index}.md`
            : `${folder}/${sourceFile.basename}.replay-${index}.md`,
        );
        index += 1;
      }
    }

    const existing = this.app.vault.getAbstractFileByPath(outputPath);
    if (existing instanceof TFolder) {
      throw new Error(`Cannot write replay over a folder: ${outputPath}`);
    }
    if (existing instanceof TFile) {
      await this.app.vault.modify(existing, markdown);
    } else {
      await this.app.vault.create(outputPath, markdown);
    }
    return outputPath;
  }

  private updateOutputStatistics(statistics: SessionStatistics, markdown: string): void {
    const outputBytes = byteLength(markdown);
    statistics.outputBytes = outputBytes;
    statistics.reductionRatio =
      statistics.sourceBytes === 0
        ? null
        : (statistics.sourceBytes - outputBytes) / statistics.sourceBytes;
  }

  private showSuccess(outputPath: string, session: CleanSession): void {
    const statistics = session.statistics;
    const warningText =
      session.warnings.length === 0
        ? ""
        : `\nWarnings: ${session.warnings.length}`;
    new Notice(
      [
        session.metadata.sourceFormat === "claude"
          ? "Claude Code replay exported"
          : "Codex replay exported",
        outputPath,
        `${statistics.cleanTurnCount} turns · ${statistics.userMessageCount} users · ${statistics.finalAnswerCount} finals`,
        `${statistics.unfinishedTurnCount} unfinished · reduction ${formatRatio(statistics.reductionRatio)}${warningText}`,
      ].join("\n"),
      10000,
    );
  }
}

class ReplaySettingTab extends PluginSettingTab {
  private readonly plugin: CodexSessionReplayPlugin;

  constructor(app: App, plugin: CodexSessionReplayPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Codex Session Replay" });
    containerEl.createEl("p", {
      text: "The plugin mechanically filters JSONL inside this Vault. It does not call Python, the network, or an LLM.",
    });

    new Setting(containerEl)
      .setName("Output folder")
      .setDesc("Vault-relative folder; leave empty to write next to the source JSONL")
      .addText((text) =>
        text
          .setPlaceholder("Same folder as source JSONL")
          .setValue(this.plugin.settings.outputFolder)
          .onChange(async (value) => {
            try {
              this.plugin.settings.outputFolder = validateVaultFolder(value);
              await this.plugin.saveSettings();
            } catch (error) {
              new Notice(errorMessage(error));
            }
          }),
      );

    new Setting(containerEl)
      .setName("Source comments")
      .setDesc("Include hidden source pointers for tracing and audit")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.includeSourceComments).onChange(async (value) => {
          this.plugin.settings.includeSourceComments = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Strict final validation")
      .setDesc("Stop instead of exporting when duplicate final sources disagree")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.strict).onChange(async (value) => {
          this.plugin.settings.strict = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Open generated replay")
      .setDesc("Open the generated Markdown after export")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.autoOpenOutput).onChange(async (value) => {
          this.plugin.settings.autoOpenOutput = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Avoid overwriting existing files")
      .setDesc("Append a numeric suffix instead of changing an existing replay")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.avoidOverwrite).onChange(async (value) => {
          this.plugin.settings.avoidOverwrite = value;
          await this.plugin.saveSettings();
        }),
      );
  }
}
