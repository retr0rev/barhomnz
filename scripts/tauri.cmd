@echo off
REM ---------------------------------------------------------------------------
REM Run a Tauri command with the MSVC environment loaded.
REM
REM Rust on Windows needs the MSVC linker (link.exe) and the Windows SDK
REM import libraries on LIB/INCLUDE. Git-bash ships its own GNU `link.exe`,
REM which shadows MSVC's and makes rustc fail with "link: extra operand".
REM vcvars64.bat fixes PATH/LIB/INCLUDE for the child process.
REM
REM   scripts\tauri.cmd dev
REM   scripts\tauri.cmd build
REM ---------------------------------------------------------------------------
call "C:\Program Files (x86)\Microsoft Visual Studio\18\BuildTools\VC\Auxiliary\Build\vcvars64.bat" >nul 2>&1
if errorlevel 1 (
  echo ERROR: could not initialise the MSVC environment. Is the C++ build tools workload installed?
  exit /b 1
)

set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
cd /d "%~dp0.."

npx tauri %*
exit /b %errorlevel%
