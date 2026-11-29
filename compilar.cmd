@echo off
rem Gera o CallBr.exe. Se o Rust estiver em D:\DevTools, usa ele sem mexer no PATH do Windows.
if not exist "D:\DevTools\Rust\cargo\bin\cargo.exe" goto build
set "RUSTUP_HOME=D:\DevTools\Rust\rustup"
set "CARGO_HOME=D:\DevTools\Rust\cargo"
set "PATH=D:\DevTools\Rust\cargo\bin;%PATH%"

:build
cd /d "%~dp0src-tauri"
cargo build --release
if errorlevel 1 goto failed
copy /y "target\release\callbr.exe" "%~dp0CallBr.exe" >nul
if errorlevel 1 goto failed
echo.
echo Pronto: "%~dp0CallBr.exe"
pause
exit /b 0

:failed
echo.
echo Nao deu certo. Se o CallBr estiver aberto, feche e tente de novo.
pause
exit /b 1
