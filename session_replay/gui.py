"""Small Windows desktop UI for converting Codex and Claude Code sessions."""

from __future__ import annotations

import threading
from dataclasses import dataclass
from pathlib import Path
from queue import Empty, Queue
import tkinter as tk
from tkinter import BooleanVar, StringVar, Tk, filedialog, messagebox, ttk
from tkinter.scrolledtext import ScrolledText

from .model import CleanSession
from .parser import SessionParseError, parse_session
from .renderer import render_json, render_markdown


PROJECT_ROOT = Path(__file__).resolve().parents[1]


def default_output_path(session_path: Path, output_format: str) -> Path:
    """Return the default output path inside the project root."""

    suffix = ".replay.md" if output_format == "markdown" else ".replay.json"
    if session_path.suffix.lower() == ".jsonl":
        filename = session_path.with_suffix(suffix).name
    else:
        filename = session_path.name + suffix
    return PROJECT_ROOT / filename


def same_path(first: Path, second: Path) -> bool:
    try:
        return first.resolve() == second.resolve()
    except OSError:
        return first.absolute() == second.absolute()


def format_bytes(value: int) -> str:
    if value < 1024:
        return f"{value} B"
    if value < 1024 * 1024:
        return f"{value / 1024:.1f} KiB"
    return f"{value / (1024 * 1024):.2f} MiB"


def format_reduction(source_bytes: int, output_bytes: int) -> str:
    if source_bytes == 0:
        return "—"
    return f"{max(0, (1 - output_bytes / source_bytes) * 100):.1f}%"


@dataclass(frozen=True)
class ConversionResult:
    session: CleanSession
    rendered: str
    output_path: Path
    output_bytes: int


class ReplayApp(Tk):
    """Tkinter interface kept deliberately dependency-free for double-click use."""

    def __init__(self) -> None:
        super().__init__()
        self.title("Session Replay Converter")
        self.geometry("1120x760")
        self.minsize(880, 620)
        self.configure(bg="#f4efe6")

        self.input_path = StringVar()
        self.output_path = StringVar()
        self.source_format = StringVar(value="auto")
        self.output_format = StringVar(value="markdown")
        self.include_source_comments = BooleanVar(value=False)
        self.status = StringVar(value="选择一个 Codex 或 Claude Code JSONL 会话开始")
        self.stats = StringVar(value="尚未转换")

        self._auto_output_path: Path | None = None
        self._current_session: CleanSession | None = None
        self._busy = False
        self._result_queue: Queue[tuple[str, object]] = Queue()

        self._configure_style()
        self._build_ui()
        self.after(80, self._bring_to_front)
        self.after(100, self._poll_result)

    def _bring_to_front(self) -> None:
        """Make a double-click launch visible even when Explorer keeps focus."""

        try:
            self.deiconify()
            self.lift()
            self.focus_force()
            self.attributes("-topmost", True)
            self.after(500, lambda: self.attributes("-topmost", False))
        except Exception:
            # Window focus is a convenience; it must never prevent conversion.
            pass

    def _configure_style(self) -> None:
        style = ttk.Style(self)
        try:
            style.theme_use("vista")
        except ttk.TclError:
            pass

        style.configure("App.TFrame", background="#f4efe6")
        style.configure("Panel.TLabelframe", background="#fffaf2", bordercolor="#d8cfc2")
        style.configure("Panel.TLabelframe.Label", background="#f4efe6", foreground="#7c746a", font=("Segoe UI", 9, "bold"))
        style.configure("App.TLabel", background="#f4efe6", foreground="#292622", font=("Segoe UI", 10))
        style.configure("Muted.TLabel", background="#f4efe6", foreground="#7c746a", font=("Segoe UI", 9))
        style.configure("Title.TLabel", background="#f4efe6", foreground="#292622", font=("Segoe UI", 23, "bold"))
        style.configure("Subtitle.TLabel", background="#f4efe6", foreground="#7c746a", font=("Segoe UI", 10))
        style.configure("Accent.TButton", background="#e45b3e", foreground="#ffffff", padding=(15, 8), font=("Segoe UI", 10, "bold"))
        style.map("Accent.TButton", background=[("active", "#c94830"), ("disabled", "#c6bdb1")])
        style.configure("Dark.TButton", background="#292622", foreground="#ffffff", padding=(11, 6))
        style.map("Dark.TButton", background=[("active", "#4a443d")])
        style.configure("Small.TButton", padding=(8, 5))
        style.configure("App.TEntry", fieldbackground="#fffaf2", foreground="#292622")
        style.configure("App.TCombobox", fieldbackground="#fffaf2", background="#fffaf2")
        style.map(
            "App.TCombobox",
            fieldbackground=[("readonly", "#fffaf2")],
            foreground=[("readonly", "#292622")],
        )
        style.configure("Stats.TLabel", background="#fffaf2", foreground="#292622", font=("Segoe UI", 10, "bold"))

    def _build_ui(self) -> None:
        container = ttk.Frame(self, style="App.TFrame", padding=(24, 20, 24, 16))
        container.pack(fill="both", expand=True)

        header = ttk.Frame(container, style="App.TFrame")
        header.pack(fill="x", pady=(0, 16))
        ttk.Label(header, text="SESSION REPLAY", style="Muted.TLabel").pack(anchor="w")
        ttk.Label(header, text="快速转换工作台", style="Title.TLabel").pack(anchor="w", pady=(3, 2))
        ttk.Label(
            header,
            text="Codex / Claude Code JSONL → Markdown 或 JSON · 本地处理，不上传会话内容",
            style="Subtitle.TLabel",
        ).pack(anchor="w")

        source_frame = ttk.LabelFrame(container, text=" 1 / 选择会话文件 ", style="Panel.TLabelframe", padding=12)
        source_frame.pack(fill="x", pady=(0, 10))
        source_row = ttk.Frame(source_frame, style="App.TFrame")
        source_row.pack(fill="x")
        self.input_entry = tk.Entry(
            source_row,
            textvariable=self.input_path,
            state="readonly",
            readonlybackground="#fffaf2",
            background="#fffaf2",
            foreground="#292622",
            disabledforeground="#292622",
            relief="solid",
            borderwidth=1,
            highlightthickness=0,
            font=("Segoe UI", 10),
        )
        self.input_entry.pack(side="left", fill="x", expand=True, padx=(0, 8), ipady=6)
        self.choose_input_button = tk.Button(
            source_row,
            text="选择 JSONL",
            command=self._choose_input,
            background="#292622",
            foreground="#fffaf2",
            activebackground="#4a443d",
            activeforeground="#fffaf2",
            disabledforeground="#b8aea2",
            relief="flat",
            borderwidth=0,
            padx=16,
            pady=8,
            font=("Segoe UI", 10, "bold"),
            cursor="hand2",
        )
        self.choose_input_button.pack(side="left")
        ttk.Label(source_frame, text="来源格式：", style="App.TLabel").pack(side="left", pady=(10, 0))
        self.source_combo = ttk.Combobox(
            source_frame,
            textvariable=self.source_format,
            values=("auto", "codex", "claude"),
            state="readonly",
            width=12,
            style="App.TCombobox",
        )
        self.source_combo.pack(side="left", padx=(6, 0), pady=(10, 0))

        output_frame = ttk.LabelFrame(container, text=" 2 / 输出设置 ", style="Panel.TLabelframe", padding=12)
        output_frame.pack(fill="x", pady=(0, 10))
        output_row = ttk.Frame(output_frame, style="App.TFrame")
        output_row.pack(fill="x")
        ttk.Label(output_row, text="输出文件", style="App.TLabel").pack(side="left", padx=(0, 8))
        self.output_entry = tk.Entry(
            output_row,
            textvariable=self.output_path,
            background="#fffaf2",
            foreground="#292622",
            insertbackground="#292622",
            relief="solid",
            borderwidth=1,
            highlightthickness=0,
            font=("Segoe UI", 10),
        )
        self.output_entry.pack(side="left", fill="x", expand=True, padx=(0, 8), ipady=6)
        tk.Button(
            output_row,
            text="另存为…",
            command=self._choose_output,
            background="#fffaf2",
            foreground="#292622",
            activebackground="#eae2d4",
            activeforeground="#292622",
            relief="solid",
            borderwidth=1,
            padx=14,
            pady=7,
            font=("Segoe UI", 10),
            cursor="hand2",
        ).pack(side="left")

        option_row = ttk.Frame(output_frame, style="App.TFrame")
        option_row.pack(fill="x", pady=(10, 0))
        ttk.Label(option_row, text="格式", style="App.TLabel").pack(side="left")
        self.output_combo = ttk.Combobox(
            option_row,
            textvariable=self.output_format,
            values=("markdown", "json"),
            state="readonly",
            width=12,
            style="App.TCombobox",
        )
        self.output_combo.pack(side="left", padx=(6, 18))
        self.source_comment_check = tk.Checkbutton(
            option_row,
            text="Markdown 保留来源行号注释",
            variable=self.include_source_comments,
            background="#f4efe6",
            foreground="#292622",
            activebackground="#f4efe6",
            activeforeground="#292622",
            selectcolor="#fffaf2",
            highlightthickness=0,
            font=("Segoe UI", 10),
            cursor="hand2",
        )
        self.source_comment_check.pack(side="left")
        self.convert_button = tk.Button(
            option_row,
            text="开始转换",
            command=self._start_conversion,
            background="#e45b3e",
            foreground="#ffffff",
            activebackground="#c94830",
            activeforeground="#ffffff",
            disabledforeground="#f7ded6",
            relief="flat",
            borderwidth=0,
            padx=18,
            pady=8,
            font=("Segoe UI", 10, "bold"),
            cursor="hand2",
        )
        self.convert_button.pack(side="right")
        self.output_combo.bind("<<ComboboxSelected>>", self._on_output_format_changed)

        stats_frame = ttk.Frame(container, style="App.TFrame")
        stats_frame.pack(fill="x", pady=(2, 10))
        ttk.Label(stats_frame, textvariable=self.stats, style="Stats.TLabel", anchor="w", padding=(10, 8)).pack(fill="x")

        preview_frame = ttk.LabelFrame(container, text=" 3 / 结果预览 ", style="Panel.TLabelframe", padding=10)
        preview_frame.pack(fill="both", expand=True)
        self.preview = ScrolledText(
            preview_frame,
            wrap="none",
            undo=False,
            height=20,
            background="#302d28",
            foreground="#f7eee0",
            insertbackground="#f7eee0",
            selectbackground="#b85a42",
            font=("Consolas", 10),
            padx=12,
            pady=10,
            relief="flat",
            borderwidth=0,
        )
        self.preview.pack(fill="both", expand=True)
        self.preview.insert("1.0", "选择文件并点击“开始转换”，这里会显示 Markdown / JSON 结果。")
        self.preview.configure(state="disabled")

        status_bar = ttk.Frame(container, style="App.TFrame")
        status_bar.pack(fill="x", pady=(10, 0))
        ttk.Label(status_bar, textvariable=self.status, style="Muted.TLabel").pack(side="left")
        ttk.Label(status_bar, text="Deterministic extraction · no LLM summarization", style="Muted.TLabel").pack(side="right")

    def _choose_input(self) -> None:
        path = filedialog.askopenfilename(
            title="选择 Codex / Claude Code JSONL",
            filetypes=(
                ("Session JSONL", "*.jsonl"),
                ("JSON files", "*.json"),
                ("All files", "*.*"),
            ),
        )
        if not path:
            return
        selected = Path(path)
        self.input_path.set(str(selected))
        self._auto_output_path = default_output_path(selected, self.output_format.get())
        self.output_path.set(str(self._auto_output_path))
        self.status.set("文件已选择，可以开始转换")

    def _choose_output(self) -> None:
        input_path = Path(self.input_path.get()) if self.input_path.get() else Path("session.jsonl")
        extension = ".md" if self.output_format.get() == "markdown" else ".json"
        selected = filedialog.asksaveasfilename(
            title="选择 replay 输出位置",
            initialdir=str(PROJECT_ROOT),
            initialfile=default_output_path(input_path, self.output_format.get()).name,
            defaultextension=extension,
            filetypes=(("Markdown", "*.md"), ("JSON", "*.json"), ("All files", "*.*")),
        )
        if selected:
            self.output_path.set(selected)
            self._auto_output_path = None

    def _on_output_format_changed(self, _event: object) -> None:
        if not self.input_path.get():
            return
        current = Path(self.output_path.get()) if self.output_path.get() else None
        if current is None or (self._auto_output_path is not None and same_path(current, self._auto_output_path)):
            new_auto = default_output_path(Path(self.input_path.get()), self.output_format.get())
            self._auto_output_path = new_auto
            self.output_path.set(str(new_auto))
        self.source_comment_check.configure(state="normal" if self.output_format.get() == "markdown" else "disabled")

    def _start_conversion(self) -> None:
        if self._busy:
            return
        if not self.input_path.get():
            messagebox.showinfo("还没有选择文件", "请先选择 Codex 或 Claude Code 的 JSONL 会话。")
            return

        input_path = Path(self.input_path.get())
        output_path = Path(self.output_path.get()) if self.output_path.get() else default_output_path(input_path, self.output_format.get())
        if not input_path.is_file():
            messagebox.showerror("输入文件不存在", f"找不到文件：\n{input_path}")
            return
        if same_path(input_path, output_path):
            messagebox.showerror("输出路径无效", "输出文件不能覆盖原始 JSONL。")
            return

        self._busy = True
        self.convert_button.configure(state="disabled", text="转换中…")
        self.choose_input_button.configure(state="disabled")
        self.status.set("正在读取并整理会话，请稍候…")
        worker = threading.Thread(
            target=self._conversion_worker,
            args=(input_path, output_path, self.source_format.get(), self.output_format.get(), self.include_source_comments.get()),
            daemon=True,
        )
        worker.start()

    def _conversion_worker(
        self,
        input_path: Path,
        output_path: Path,
        source_format: str,
        output_format: str,
        include_source_comments: bool,
    ) -> None:
        try:
            session = parse_session(input_path, source_format=source_format)
            rendered = (
                render_json(session)
                if output_format == "json"
                else render_markdown(session, include_source_comments=include_source_comments)
            )
            output_path.parent.mkdir(parents=True, exist_ok=True)
            with output_path.open("w", encoding="utf-8", newline="") as handle:
                handle.write(rendered)
            result = ConversionResult(
                session=session,
                rendered=rendered,
                output_path=output_path,
                output_bytes=len(rendered.encode("utf-8")),
            )
            self._result_queue.put(("success", result))
        except (OSError, SessionParseError, ValueError) as error:
            self._result_queue.put(("error", str(error)))

    def _poll_result(self) -> None:
        try:
            result_type, payload = self._result_queue.get_nowait()
        except Empty:
            self.after(100, self._poll_result)
            return

        self._busy = False
        self.convert_button.configure(state="normal", text="开始转换")
        self.choose_input_button.configure(state="normal")
        if result_type == "success":
            assert isinstance(payload, ConversionResult)
            self._show_result(payload)
        else:
            self.status.set("转换失败")
            messagebox.showerror("转换失败", str(payload))
        self.after(100, self._poll_result)

    def _show_result(self, result: ConversionResult) -> None:
        self._current_session = result.session
        statistics = result.session.statistics
        statistics.output_bytes = result.output_bytes
        statistics.reduction_ratio = (
            (statistics.source_bytes - result.output_bytes) / statistics.source_bytes
            if statistics.source_bytes
            else None
        )
        self.preview.configure(state="normal")
        self.preview.delete("1.0", "end")
        self.preview.insert("1.0", result.rendered)
        self.preview.configure(state="disabled")
        self.stats.set(
            f"来源：{('Claude Code' if result.session.metadata.source_format == 'claude' else 'Codex')}    "
            f"轮次：{statistics.clean_turn_count}    用户消息：{statistics.user_message_count}    "
            f"最终回答：{statistics.final_answer_count}    输出：{format_bytes(result.output_bytes)}    "
            f"压缩：{format_reduction(statistics.source_bytes, result.output_bytes)}"
        )
        warning_text = f"，有 {len(result.session.warnings)} 条解析提示" if result.session.warnings else ""
        self.status.set(f"已写出：{result.output_path}{warning_text}")


def main() -> None:
    app = ReplayApp()
    app.mainloop()


if __name__ == "__main__":  # pragma: no cover - exercised by start_gui.bat
    main()
