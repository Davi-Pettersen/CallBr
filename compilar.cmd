@echo off
rem Gera o FlashCord.exe. Se o Rust estiver em D:\DevTools, usa ele sem mexer no PATH do Windows.
if not exist "D:\DevTools\Rust\cargo\bin\cargo.exe" goto build
set "RUSTUP_HOME=D:\DevTools\Rust\rustup"
set "CARGO_HOME=D:\DevTools\Rust\cargo"
set "PATH=D:\DevTools\Rust\cargo\bin;%PATH%"

:build
cd /d "%~dp0src-tauri"
cargo build --release
if errorlevel 1 goto failed
copy /y "target\release\flashcord.exe" "%~dp0FlashCord.exe" >nul
if errorlevel 1 goto failed
echo.
echo Pronto: "%~dp0FlashCord.exe"
pause
exit /b 0

:failed
echo.
echo Nao deu certo. Se o FlashCord estiver aberto, feche e tente de novo.
pause
exit /b 1
