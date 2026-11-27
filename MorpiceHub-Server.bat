@echo off
setlocal
cd /d "%~dp0"

:: -------------------------------------------------------------
:: MorpiceHub â€” headless server launcher
::
:: Runs the API + web app with no GUI, which is what a machine that
:: starts at boot needs: the Control Center is a tkinter window and
:: requires somebody to be logged in, so it cannot be used for an
:: unattended service.
::
:: Stays in the foreground on purpose. Task Scheduler treats the
:: process exiting as the task ending, which is how it knows to
:: restart it.
:: -------------------------------------------------------------

set "VENV_PYTHON=%~dp0.venv\Scripts\python.exe"

if not exist "%VENV_PYTHON%" (
    echo [ERROR] No virtual environment at .venv\Scripts\python.exe
    echo Create one with:
    echo   python -m venv .venv
    echo   .venv\Scripts\pip install -e backend
    echo.
    pause
    exit /b 1
)

if not exist "%~dp0frontend\dist\index.html" (
    echo [WARN] frontend\dist is missing - the web app will not be served.
    echo Build it with:  cd frontend ^&^& npm install ^&^& npm run build
    echo Continuing with the API only...
    echo.
)

if not exist "%~dp0logs" mkdir "%~dp0logs"

echo Starting MorpiceHub on http://0.0.0.0:2940
echo Logs: %~dp0logs\server.log
echo.

"%VENV_PYTHON%" -m uvicorn app.main:app ^
    --app-dir backend ^
    --host 0.0.0.0 ^
    --port 2940 >> "%~dp0logs\server.log" 2>&1

echo.
echo [ERROR] MorpiceHub exited. Last lines of the log:
powershell -NoProfile -Command "Get-Content '%~dp0logs\server.log' -Tail 20"
exit /b 1

