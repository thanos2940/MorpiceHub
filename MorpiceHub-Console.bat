@echo off
setlocal
cd /d "%~dp0"

:: -------------------------------------------------------------
:: MorpiceHub GUI Launcher (Console Debug Mode)
:: Shows command line output and error stack traces
:: -------------------------------------------------------------

set VENV_PYTHON="%~dp0.venv\Scripts\python.exe"
set SCRIPT_PATH="%~dp0scripts\gui_manager.py"

if exist %VENV_PYTHON% (
    %VENV_PYTHON% %SCRIPT_PATH%
    goto end
)

where python >nul 2>nul
if %ERRORLEVEL% equ 0 (
    python %SCRIPT_PATH%
    goto end
)

echo [ERROR] Python was not found in .venv or system PATH.
pause

:end
