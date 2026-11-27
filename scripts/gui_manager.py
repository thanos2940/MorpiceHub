"""MorpiceHub Desktop Control Center & Process Manager GUI.

Provides a unified native Windows GUI to:
- Start, Stop, and Restart Backend (FastAPI on port 2940)
- Start, Stop, and Restart Frontend (Vite on port 5173)
- Live log streaming with tabs (All, Backend, Frontend)
- 1-click 'Open in Browser' (http://localhost:2940)
- 1-click 'Copy Logs' & 'Export Logs' to file
- Clean process tree termination on Windows (no orphan ports)
"""

from __future__ import annotations

import os
import queue
import shutil
import socket
import subprocess
import sys
import threading
import time
import webbrowser
from datetime import datetime
from pathlib import Path
import tkinter as tk
from tkinter import filedialog, messagebox, ttk
from tkinter.scrolledtext import ScrolledText

REPO_ROOT = Path(__file__).resolve().parents[1]
LOGS_DIR = REPO_ROOT / "logs"
LOGS_DIR.mkdir(parents=True, exist_ok=True)

PYTHON_EXE = (
    str(REPO_ROOT / ".venv" / "Scripts" / "python.exe")
    if (REPO_ROOT / ".venv" / "Scripts" / "python.exe").exists()
    else sys.executable
)

NPM_EXE = shutil.which("npm.cmd") or shutil.which("npm") or "npm"

# Dark Warm Morpice Palette
BG_MAIN = "#140f0c"
BG_CARD = "#1c1511"
BG_CARD_HOVER = "#241c16"
BG_CONSOLE = "#0c0907"
BORDER_COLOR = "#32261e"
TEXT_WHITE = "#fdfbf7"
TEXT_MUTED = "#b5a698"
TANGERINE = "#f27212"
TANGERINE_HOVER = "#ff852e"
SAGE_GREEN = "#10b981"
AMBER = "#f59e0b"
ROSE = "#ef4444"
INDIGO = "#6366f1"


def is_port_in_use(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.4)
        return s.connect_ex(("127.0.0.1", port)) == 0


def kill_proc_tree(pid: int) -> None:
    if os.name == "nt":
        subprocess.run(
            ["taskkill", "/F", "/T", "/PID", str(pid)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=subprocess.CREATE_NO_WINDOW if hasattr(subprocess, "CREATE_NO_WINDOW") else 0,
        )
    else:
        try:
            os.kill(pid, 9)
        except OSError:
            pass


class ProcessWorker:
    def __init__(
        self,
        name: str,
        cmd: list[str],
        cwd: Path,
        log_queue: queue.Queue,
        on_status_change,
    ):
        self.name = name
        self.cmd = cmd
        self.cwd = cwd
        self.log_queue = log_queue
        self.on_status_change = on_status_change
        self.proc: subprocess.Popen | None = None
        self.running = False
        self.lock = threading.Lock()

    def start(self) -> bool:
        with self.lock:
            if self.running and self.proc and self.proc.poll() is None:
                return True

            try:
                creation_flags = 0
                if os.name == "nt" and hasattr(subprocess, "CREATE_NO_WINDOW"):
                    creation_flags = subprocess.CREATE_NO_WINDOW

                env = os.environ.copy()
                env["PYTHONUNBUFFERED"] = "1"

                self.proc = subprocess.Popen(
                    self.cmd,
                    cwd=str(self.cwd),
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                    bufsize=1,
                    env=env,
                    creationflags=creation_flags,
                )
                self.running = True
                self.on_status_change(self.name, True, self.proc.pid)

                t = threading.Thread(target=self._reader_thread, daemon=True)
                t.start()
                return True
            except Exception as exc:
                self.log_queue.put(
                    (
                        self.name,
                        f"[{datetime.now().strftime('%H:%M:%S')}] [ERROR] Failed to start {self.name}: {exc}\n",
                    )
                )
                self.running = False
                self.on_status_change(self.name, False, None)
                return False

    def _reader_thread(self):
        if not self.proc or not self.proc.stdout:
            return

        try:
            for line in iter(self.proc.stdout.readline, ""):
                if not line:
                    break
                now_str = datetime.now().strftime("%H:%M:%S")
                self.log_queue.put((self.name, f"[{now_str}] [{self.name}] {line}"))
        except Exception:
            pass
        finally:
            with self.lock:
                self.running = False
                self.on_status_change(self.name, False, None)
            now_str = datetime.now().strftime("%H:%M:%S")
            self.log_queue.put(
                (self.name, f"[{now_str}] [{self.name}] Process terminated.\n")
            )

    def stop(self):
        with self.lock:
            if self.proc and self.proc.poll() is None:
                kill_proc_tree(self.proc.pid)
            self.running = False
            self.on_status_change(self.name, False, None)


class MorpiceHubGUI:
    def __init__(self, root: tk.Tk):
        self.root = root
        self.root.title("MorpiceHub Control Center")
        self.root.geometry("960x680")
        self.root.minsize(800, 560)
        self.root.configure(bg=BG_MAIN)

        # Set taskbar icon if available
        ico_path = REPO_ROOT / "frontend" / "public" / "favicon.ico"
        if ico_path.exists():
            try:
                self.root.iconbitmap(str(ico_path))
            except Exception:
                pass

        self.log_queue = queue.Queue()
        self.backend_pid: int | None = None
        self.frontend_pid: int | None = None
        self.backend_running = False
        self.frontend_running = False

        self.backend_worker = ProcessWorker(
            name="Backend",
            cmd=[
                PYTHON_EXE,
                "-m",
                "uvicorn",
                "app.main:app",
                "--app-dir",
                "backend",
                "--host",
                "0.0.0.0",
                "--port",
                "2940",
            ],
            cwd=REPO_ROOT,
            log_queue=self.log_queue,
            on_status_change=self._on_worker_status_change,
        )

        self.frontend_worker = ProcessWorker(
            name="Frontend",
            cmd=[NPM_EXE, "run", "dev"],
            cwd=REPO_ROOT / "frontend",
            log_queue=self.log_queue,
            on_status_change=self._on_worker_status_change,
        )

        self._setup_styles()
        self._build_ui()

        # Periodic log drain and status polling
        self.root.after(100, self._drain_logs)
        self.root.after(1000, self._poll_ports)

        self.root.protocol("WM_DELETE_WINDOW", self._on_close)

    def _setup_styles(self):
        style = ttk.Style()
        style.theme_use("clam")
        style.configure(".", background=BG_MAIN, foreground=TEXT_WHITE)
        style.configure("TFrame", background=BG_MAIN)
        style.configure("Card.TFrame", background=BG_CARD)

        style.configure(
            "Primary.TButton",
            background=TANGERINE,
            foreground="white",
            font=("Segoe UI", 9, "bold"),
            borderwidth=0,
            padding=6,
        )
        style.map(
            "Primary.TButton",
            background=[("active", TANGERINE_HOVER), ("disabled", "#5c4333")],
        )

        style.configure(
            "Danger.TButton",
            background=ROSE,
            foreground="white",
            font=("Segoe UI", 9, "bold"),
            borderwidth=0,
            padding=6,
        )
        style.map("Danger.TButton", background=[("active", "#dc2626")])

        style.configure(
            "Ghost.TButton",
            background="#2a2019",
            foreground=TEXT_WHITE,
            font=("Segoe UI", 9),
            borderwidth=0,
            padding=6,
        )
        style.map("Ghost.TButton", background=[("active", "#3b2c22")])

    def _build_ui(self):
        # 1. Top Header
        header = tk.Frame(self.root, bg=BG_MAIN, padx=18, pady=12)
        header.pack(fill=tk.X)

        left_header = tk.Frame(header, bg=BG_MAIN)
        left_header.pack(side=tk.LEFT)

        title_lbl = tk.Label(
            left_header,
            text="MorpiceHub Control Center",
            font=("Segoe UI", 16, "bold"),
            bg=BG_MAIN,
            fg=TEXT_WHITE,
        )
        title_lbl.pack(anchor="w")

        sub_lbl = tk.Label(
            left_header,
            text="Private Plex Server Companion & Smart Assistant",
            font=("Segoe UI", 9),
            bg=BG_MAIN,
            fg=TEXT_MUTED,
        )
        sub_lbl.pack(anchor="w")

        right_header = tk.Frame(header, bg=BG_MAIN)
        right_header.pack(side=tk.RIGHT)

        open_btn = tk.Button(
            right_header,
            text="Open in Browser (Port 2940)",
            command=self.open_browser,
            font=("Segoe UI", 9, "bold"),
            bg=TANGERINE,
            fg="white",
            activebackground=TANGERINE_HOVER,
            activeforeground="white",
            relief=tk.FLAT,
            padx=14,
            pady=6,
            cursor="hand2",
        )
        open_btn.pack(side=tk.RIGHT, padx=4)

        # 2. Control Panels Area
        ctrl_frame = tk.Frame(self.root, bg=BG_MAIN, padx=18, pady=4)
        ctrl_frame.pack(fill=tk.X)

        # Backend Card
        self.b_card = tk.Frame(
            ctrl_frame,
            bg=BG_CARD,
            highlightbackground=BORDER_COLOR,
            highlightthickness=1,
            padx=14,
            pady=12,
        )
        self.b_card.pack(side=tk.LEFT, fill=tk.BOTH, expand=True, padx=(0, 6))

        b_title = tk.Label(
            self.b_card,
            text="Backend (FastAPI)",
            font=("Segoe UI", 11, "bold"),
            bg=BG_CARD,
            fg=TEXT_WHITE,
        )
        b_title.pack(anchor="w")

        self.b_status_lbl = tk.Label(
            self.b_card,
            text="● Stopped (Port 2940)",
            font=("Segoe UI", 9, "bold"),
            bg=BG_CARD,
            fg=ROSE,
        )
        self.b_status_lbl.pack(anchor="w", pady=(2, 8))

        b_btn_box = tk.Frame(self.b_card, bg=BG_CARD)
        b_btn_box.pack(fill=tk.X)

        self.b_start_btn = tk.Button(
            b_btn_box,
            text="▶ Start",
            command=self.start_backend,
            font=("Segoe UI", 9, "bold"),
            bg="#2a2019",
            fg=TEXT_WHITE,
            activebackground="#3b2c22",
            relief=tk.FLAT,
            padx=10,
            pady=4,
            cursor="hand2",
        )
        self.b_start_btn.pack(side=tk.LEFT, padx=(0, 4))

        self.b_stop_btn = tk.Button(
            b_btn_box,
            text="⏹ Stop",
            command=self.stop_backend,
            font=("Segoe UI", 9),
            bg="#2a2019",
            fg=TEXT_MUTED,
            activebackground="#3b2c22",
            relief=tk.FLAT,
            padx=10,
            pady=4,
            cursor="hand2",
        )
        self.b_stop_btn.pack(side=tk.LEFT, padx=4)

        self.b_restart_btn = tk.Button(
            b_btn_box,
            text="↻ Restart",
            command=self.restart_backend,
            font=("Segoe UI", 9),
            bg="#2a2019",
            fg=TEXT_MUTED,
            activebackground="#3b2c22",
            relief=tk.FLAT,
            padx=10,
            pady=4,
            cursor="hand2",
        )
        self.b_restart_btn.pack(side=tk.LEFT, padx=4)

        # Frontend Card
        self.f_card = tk.Frame(
            ctrl_frame,
            bg=BG_CARD,
            highlightbackground=BORDER_COLOR,
            highlightthickness=1,
            padx=14,
            pady=12,
        )
        self.f_card.pack(side=tk.LEFT, fill=tk.BOTH, expand=True, padx=(6, 0))

        f_title = tk.Label(
            self.f_card,
            text="Frontend (Vite Dev)",
            font=("Segoe UI", 11, "bold"),
            bg=BG_CARD,
            fg=TEXT_WHITE,
        )
        f_title.pack(anchor="w")

        self.f_status_lbl = tk.Label(
            self.f_card,
            text="● Stopped (Port 5173)",
            font=("Segoe UI", 9, "bold"),
            bg=BG_CARD,
            fg=ROSE,
        )
        self.f_status_lbl.pack(anchor="w", pady=(2, 8))

        f_btn_box = tk.Frame(self.f_card, bg=BG_CARD)
        f_btn_box.pack(fill=tk.X)

        self.f_start_btn = tk.Button(
            f_btn_box,
            text="▶ Start",
            command=self.start_frontend,
            font=("Segoe UI", 9, "bold"),
            bg="#2a2019",
            fg=TEXT_WHITE,
            activebackground="#3b2c22",
            relief=tk.FLAT,
            padx=10,
            pady=4,
            cursor="hand2",
        )
        self.f_start_btn.pack(side=tk.LEFT, padx=(0, 4))

        self.f_stop_btn = tk.Button(
            f_btn_box,
            text="⏹ Stop",
            command=self.stop_frontend,
            font=("Segoe UI", 9),
            bg="#2a2019",
            fg=TEXT_MUTED,
            activebackground="#3b2c22",
            relief=tk.FLAT,
            padx=10,
            pady=4,
            cursor="hand2",
        )
        self.f_stop_btn.pack(side=tk.LEFT, padx=4)

        self.f_restart_btn = tk.Button(
            f_btn_box,
            text="↻ Restart",
            command=self.restart_frontend,
            font=("Segoe UI", 9),
            bg="#2a2019",
            fg=TEXT_MUTED,
            activebackground="#3b2c22",
            relief=tk.FLAT,
            padx=10,
            pady=4,
            cursor="hand2",
        )
        self.f_restart_btn.pack(side=tk.LEFT, padx=4)

        # 3. Master Controls Bar
        master_bar = tk.Frame(self.root, bg=BG_MAIN, padx=18, pady=8)
        master_bar.pack(fill=tk.X)

        start_all_btn = tk.Button(
            master_bar,
            text="▶ Start All (Backend + Frontend)",
            command=self.start_all,
            font=("Segoe UI", 9, "bold"),
            bg=SAGE_GREEN,
            fg="white",
            activebackground="#059669",
            relief=tk.FLAT,
            padx=14,
            pady=6,
            cursor="hand2",
        )
        start_all_btn.pack(side=tk.LEFT, padx=(0, 6))

        stop_all_btn = tk.Button(
            master_bar,
            text="■ Stop All",
            command=self.stop_all,
            font=("Segoe UI", 9, "bold"),
            bg=ROSE,
            fg="white",
            activebackground="#dc2626",
            relief=tk.FLAT,
            padx=14,
            pady=6,
            cursor="hand2",
        )
        stop_all_btn.pack(side=tk.LEFT, padx=6)

        restart_all_btn = tk.Button(
            master_bar,
            text="↻ Restart All",
            command=self.restart_all,
            font=("Segoe UI", 9),
            bg="#2a2019",
            fg=TEXT_WHITE,
            activebackground="#3b2c22",
            relief=tk.FLAT,
            padx=12,
            pady=6,
            cursor="hand2",
        )
        restart_all_btn.pack(side=tk.LEFT, padx=6)

        # 4. Logs Header & Toolbar
        log_header = tk.Frame(self.root, bg=BG_MAIN, padx=18)
        log_header.pack(fill=tk.X, pady=(8, 4))

        log_title = tk.Label(
            log_header,
            text="Live Logs",
            font=("Segoe UI", 11, "bold"),
            bg=BG_MAIN,
            fg=TEXT_WHITE,
        )
        log_title.pack(side=tk.LEFT)

        # Filter Tabs
        self.log_filter_var = tk.StringVar(value="All")
        for tab_val in ["All", "Backend", "Frontend"]:
            r = tk.Radiobutton(
                log_header,
                text=tab_val,
                variable=self.log_filter_var,
                value=tab_val,
                command=self._refresh_log_view,
                bg=BG_MAIN,
                fg=TEXT_WHITE,
                selectcolor=BG_CARD,
                activebackground=BG_MAIN,
                activeforeground=TANGERINE,
                font=("Segoe UI", 8),
            )
            r.pack(side=tk.LEFT, padx=6)

        # Action Buttons on Right
        open_folder_btn = tk.Button(
            log_header,
            text="Open Folder",
            command=self.open_logs_folder,
            font=("Segoe UI", 8),
            bg="#2a2019",
            fg=TEXT_WHITE,
            relief=tk.FLAT,
            padx=8,
            pady=3,
            cursor="hand2",
        )
        open_folder_btn.pack(side=tk.RIGHT, padx=3)

        save_logs_btn = tk.Button(
            log_header,
            text="Export Logs",
            command=self.export_logs,
            font=("Segoe UI", 8),
            bg="#2a2019",
            fg=TEXT_WHITE,
            relief=tk.FLAT,
            padx=8,
            pady=3,
            cursor="hand2",
        )
        save_logs_btn.pack(side=tk.RIGHT, padx=3)

        copy_logs_btn = tk.Button(
            log_header,
            text="Copy Logs",
            command=self.copy_logs,
            font=("Segoe UI", 8),
            bg="#2a2019",
            fg=TEXT_WHITE,
            relief=tk.FLAT,
            padx=8,
            pady=3,
            cursor="hand2",
        )
        copy_logs_btn.pack(side=tk.RIGHT, padx=3)

        clear_btn = tk.Button(
            log_header,
            text="Clear",
            command=self.clear_logs,
            font=("Segoe UI", 8),
            bg="#2a2019",
            fg=TEXT_MUTED,
            relief=tk.FLAT,
            padx=8,
            pady=3,
            cursor="hand2",
        )
        clear_btn.pack(side=tk.RIGHT, padx=3)

        # 5. Log View Area
        log_frame = tk.Frame(self.root, bg=BG_MAIN, padx=18)
        log_frame.pack(fill=tk.BOTH, expand=True, pady=(0, 14))

        self.log_text = ScrolledText(
            log_frame,
            wrap=tk.WORD,
            bg=BG_CONSOLE,
            fg=TEXT_WHITE,
            insertbackground=TANGERINE,
            font=("Consolas", 9),
            relief=tk.FLAT,
            highlightbackground=BORDER_COLOR,
            highlightthickness=1,
        )
        self.log_text.pack(fill=tk.BOTH, expand=True)

        # Tag configurations for colors
        self.log_text.tag_config("Backend", foreground="#38bdf8")
        self.log_text.tag_config("Frontend", foreground="#fb923c")
        self.log_text.tag_config("ERROR", foreground="#f87171")
        self.log_text.tag_config("INFO", foreground="#a7f3d0")

        # In-memory log buffer for tab filtering
        self.log_entries: list[tuple[str, str]] = []

    def _on_worker_status_change(self, name: str, is_running: bool, pid: int | None):
        def update():
            if name == "Backend":
                self.backend_running = is_running
                self.backend_pid = pid
                if is_running:
                    self.b_status_lbl.config(
                        text=f"● Running (PID: {pid} · Port 2940)", fg=SAGE_GREEN
                    )
                    self.b_start_btn.config(state=tk.DISABLED, bg="#1c1511")
                    self.b_stop_btn.config(state=tk.NORMAL, bg=ROSE, fg="white")
                    self.b_restart_btn.config(state=tk.NORMAL, bg="#2a2019", fg=TEXT_WHITE)
                else:
                    self.b_status_lbl.config(text="● Stopped (Port 2940)", fg=ROSE)
                    self.b_start_btn.config(state=tk.NORMAL, bg=TANGERINE, fg="white")
                    self.b_stop_btn.config(state=tk.DISABLED, bg="#2a2019", fg=TEXT_MUTED)
                    self.b_restart_btn.config(state=tk.DISABLED, bg="#2a2019", fg=TEXT_MUTED)

            elif name == "Frontend":
                self.frontend_running = is_running
                self.frontend_pid = pid
                if is_running:
                    self.f_status_lbl.config(
                        text=f"● Running (PID: {pid} · Port 5173)", fg=SAGE_GREEN
                    )
                    self.f_start_btn.config(state=tk.DISABLED, bg="#1c1511")
                    self.f_stop_btn.config(state=tk.NORMAL, bg=ROSE, fg="white")
                    self.f_restart_btn.config(state=tk.NORMAL, bg="#2a2019", fg=TEXT_WHITE)
                else:
                    self.f_status_lbl.config(text="● Stopped (Port 5173)", fg=ROSE)
                    self.f_start_btn.config(state=tk.NORMAL, bg=TANGERINE, fg="white")
                    self.f_stop_btn.config(state=tk.DISABLED, bg="#2a2019", fg=TEXT_MUTED)
                    self.f_restart_btn.config(state=tk.DISABLED, bg="#2a2019", fg=TEXT_MUTED)

        self.root.after(0, update)

    def _drain_logs(self):
        try:
            while True:
                name, text = self.log_queue.get_nowait()
                self.log_entries.append((name, text))
                if len(self.log_entries) > 3000:
                    self.log_entries.pop(0)

                # Append to disk log file
                try:
                    disk_file = LOGS_DIR / f"{name.lower()}.log"
                    with open(disk_file, "a", encoding="utf-8") as f:
                        f.write(text)
                except Exception:
                    pass

                # Filter condition
                active_filter = self.log_filter_var.get()
                if active_filter == "All" or active_filter == name:
                    self.log_text.insert(tk.END, text, name)
                    self.log_text.see(tk.END)
        except queue.Empty:
            pass
        finally:
            self.root.after(100, self._drain_logs)

    def _refresh_log_view(self):
        active_filter = self.log_filter_var.get()
        self.log_text.delete("1.0", tk.END)
        for name, text in self.log_entries:
            if active_filter == "All" or active_filter == name:
                self.log_text.insert(tk.END, text, name)
        self.log_text.see(tk.END)

    def _poll_ports(self):
        # Subtle real-time detection if someone killed processes externally
        if not self.backend_running and is_port_in_use(2940):
            self.b_status_lbl.config(text="● Active outside GUI (Port 2940)", fg=AMBER)
        if not self.frontend_running and is_port_in_use(5173):
            self.f_status_lbl.config(text="● Active outside GUI (Port 5173)", fg=AMBER)
        self.root.after(2000, self._poll_ports)

    # Actions
    def start_backend(self):
        self.backend_worker.start()

    def stop_backend(self):
        self.backend_worker.stop()

    def restart_backend(self):
        self.stop_backend()
        self.root.after(600, self.start_backend)

    def start_frontend(self):
        self.frontend_worker.start()

    def stop_frontend(self):
        self.frontend_worker.stop()

    def restart_frontend(self):
        self.stop_frontend()
        self.root.after(600, self.start_frontend)

    def start_all(self):
        self.start_backend()
        self.root.after(1000, self.start_frontend)

    def stop_all(self):
        self.stop_backend()
        self.stop_frontend()

    def restart_all(self):
        self.stop_all()
        self.root.after(1000, self.start_all)

    def open_browser(self):
        url = "http://localhost:5173" if self.frontend_running else "http://localhost:2940"
        webbrowser.open(url)

    def clear_logs(self):
        self.log_entries.clear()
        self.log_text.delete("1.0", tk.END)

    def copy_logs(self):
        content = self.log_text.get("1.0", tk.END).strip()
        if content:
            self.root.clipboard_clear()
            self.root.clipboard_append(content)
            messagebox.showinfo(
                "MorpiceHub",
                "Logs successfully copied to clipboard!",
                parent=self.root,
            )

    def export_logs(self):
        content = self.log_text.get("1.0", tk.END).strip()
        if not content:
            messagebox.showwarning("MorpiceHub", "No logs to export.", parent=self.root)
            return

        now_str = datetime.now().strftime("%Y%m%d_%H%M%S")
        initial_file = f"morpicehub_logs_{now_str}.txt"
        dest = filedialog.asksaveasfilename(
            parent=self.root,
            initialdir=str(LOGS_DIR),
            initialfile=initial_file,
            defaultextension=".txt",
            filetypes=[("Text files", "*.txt"), ("Log files", "*.log"), ("All files", "*.*")],
        )
        if dest:
            with open(dest, "w", encoding="utf-8") as f:
                f.write(content)
            messagebox.showinfo(
                "MorpiceHub", f"Logs saved to:\n{dest}", parent=self.root
            )

    def open_logs_folder(self):
        if os.name == "nt":
            os.startfile(str(LOGS_DIR))
        else:
            subprocess.run(["xdg-open", str(LOGS_DIR)])

    def _on_close(self):
        if self.backend_running or self.frontend_running:
            ans = messagebox.askyesno(
                "MorpiceHub",
                "Do you want to stop running services before closing?",
                parent=self.root,
            )
            if ans:
                self.stop_all()
                time.sleep(0.5)
        self.root.destroy()


def main():
    # Launched via pythonw.exe from the .bat there is no console, so an
    # unhandled exception would make a double-click look like it did nothing.
    # Surface it as a dialog and leave a log behind instead.
    try:
        root = tk.Tk()
        MorpiceHubGUI(root)
        root.mainloop()
    except Exception:
        import traceback

        report = traceback.format_exc()
        stamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        try:
            (LOGS_DIR / "launcher-error.log").write_text(
                stamp + "\n" + report, encoding="utf-8"
            )
        except OSError:
            pass
        try:
            alert = tk.Tk()
            alert.withdraw()
            messagebox.showerror(
                "MorpiceHub could not start",
                report + "\nSaved to logs\\launcher-error.log",
            )
            alert.destroy()
        except Exception:
            pass
        raise


if __name__ == "__main__":
    main()
