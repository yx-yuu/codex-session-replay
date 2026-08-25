@echo off
setlocal
cd /d "%~dp0"
set "PYTHONPATH=%~dp0;%PYTHONPATH%"

rem Prefer pythonw from the active PATH. It is normally paired with python.
where pythonw >nul 2>nul
if not errorlevel 1 (
    pythonw -m session_replay.gui
    if errorlevel 1 goto :error
    goto :done
)

rem Fall back to the Windows Python launcher when pythonw is not on PATH.
where pyw >nul 2>nul
if not errorlevel 1 (
    pyw -3 -m session_replay.gui
    if errorlevel 1 goto :error
    goto :done
)

where python >nul 2>nul
if not errorlevel 1 (
    python -m session_replay.gui
    if errorlevel 1 goto :error
    goto :done
)

echo [session-replay] 未找到 Python 3，请先安装 Python 3.10 或更高版本。
goto :error

:error
echo.
echo [session-replay] 启动失败。请确认 Python 3.10+ 已安装，并在项目根目录运行此文件。
pause

:done
endlocal
