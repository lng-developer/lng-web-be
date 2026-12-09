@echo off
cd /d "%~dp0"
"%~dp0.venv\Scripts\python.exe" "%~dp0worker.py" >> "%~dp0worker.log" 2>&1
exit /b %errorlevel%
