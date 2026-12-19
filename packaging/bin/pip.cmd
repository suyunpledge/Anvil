@echo off
if defined VIRTUAL_ENV (
  "%VIRTUAL_ENV%\Scripts\python.exe" -m pip %*
  exit /b
)
"%~dp0..\python\python.exe" -m pip %*
