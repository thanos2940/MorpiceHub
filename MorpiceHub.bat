@echo off
setlocal
cd /d "%~dp0"

:: -------------------------------------------------------------
:: MorpiceHub GUI Launcher
:: Starts the native desktop Control Center (Backend + Frontend)
:: -------------------------------------------------------------

set VENV_PYTHONW="%~dp0.venv\Scripts\pythonw.exe"
set VENV_PYTHON="%~dp0.venv\Scripts\python.exe"
set SCRIPT_PATH="%~dp0scripts\gui_manager.py"

if exist %VENV_PYTHONW% (
    start "" %VENV_PYTHONW% %SCRIPT_PATH%
    exit /b 0
)

if exist %VENV_PYTHON% (
    start "" %VENV_PYTHON% %SCRIPT_PATH%
    exit /b 0
)

where pythonw >nul 2>nul
if %ERRORLEVEL% equ 0 (
    start "" pythonw %SCRIPT_PATH%
    exit /b 0
)

where python >nul 2>nul
if %ERRORLEVEL% equ 0 (
    start "" python %SCRIPT_PATH%
    exit /b 0
)

echo [ERROR] Python was not found in .venv or system PATH.
echo Please ensure Python is installed and run:
echo   python -m venv .venv
echo   .venv\Scripts\pip install -r backend\requirements.txt
echo.
pause
exit /b 1
