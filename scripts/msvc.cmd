@echo off
REM Run any command with the MSVC + Rust environment loaded.
REM Fixes the Git-bash `link.exe` shadowing that breaks rustc linking.
REM
REM   scripts\msvc.cmd cargo check --manifest-path src-tauri\Cargo.toml
call "C:\Program Files (x86)\Microsoft Visual Studio\18\BuildTools\VC\Auxiliary\Build\vcvars64.bat" >nul 2>&1
if errorlevel 1 (
  echo ERROR: MSVC environment unavailable.
  exit /b 1
)
set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
cd /d "%~dp0.."
%*
exit /b %errorlevel%
