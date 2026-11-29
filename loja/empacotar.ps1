# Gera o pacote .msix para enviar à Microsoft Store. Rode o compilar.cmd antes.
# A Store assina o pacote; por isso ele sai daqui sem assinatura.
$ErrorActionPreference = 'Stop'
$loja = $PSScriptRoot
$exe = Join-Path (Split-Path $loja) 'src-tauri\target\release\callbr.exe'
if (-not (Test-Path $exe)) { throw 'Não achei o app compilado. Rode o compilar.cmd antes.' }

$dados = [IO.File]::ReadAllText("$loja\identidade.json", [Text.Encoding]::UTF8) | ConvertFrom-Json
# Sem os dados do Partner Center, sai um pacote só para conferir (a Store não aceita).
$teste = [bool]($dados.PSObject.Properties.Value -like 'PREENCHER*')
if ($teste) {
  $dados.nome = 'Teste.CallBr'
  $dados.editor = 'CN=Teste'
  $dados.nomeDoEditor = 'Teste'
}
if ($dados.versao -notmatch '^[1-9]\d*\.\d+\.\d+\.0$') {
  throw 'A versão precisa ser como 1.0.0.0: não começa com 0 e termina em .0.'
}

$kits = (Get-ItemProperty 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows Kits\Installed Roots').KitsRoot10
$makeappx = Get-ChildItem (Join-Path $kits 'bin\*\x64\makeappx.exe') | Sort-Object FullName | Select-Object -Last 1
if (-not $makeappx) { throw 'Não achei o makeappx.exe do Windows SDK.' }

$conteudo = Join-Path $loja 'saida\conteudo'
if (Test-Path $conteudo) { Remove-Item $conteudo -Recurse -Force }
New-Item -ItemType Directory -Force $conteudo | Out-Null
Copy-Item $exe (Join-Path $conteudo 'CallBr.exe')
Copy-Item "$loja\Assets" $conteudo -Recurse

$manifesto = [IO.File]::ReadAllText("$loja\AppxManifest.xml", [Text.Encoding]::UTF8)
foreach ($campo in 'nome', 'editor', 'nomeDoEditor', 'titulo', 'versao') {
  $manifesto = $manifesto.Replace("{{$campo}}", [Security.SecurityElement]::Escape($dados.$campo))
}
[IO.File]::WriteAllText((Join-Path $conteudo 'AppxManifest.xml'), $manifesto, (New-Object Text.UTF8Encoding $false))

$sufixo = if ($teste) { 'TESTE' } else { $dados.versao }
$pacote = Join-Path $loja "saida\CallBr_$sufixo.msix"
& $makeappx.FullName pack /d $conteudo /p $pacote /o | Out-String -Stream | Where-Object { $_ -match 'error|warning|succeeded' }
if ($LASTEXITCODE -ne 0) { throw 'O makeappx recusou o pacote.' }

''
"Pronto: $pacote"
if ($teste) { 'ATENÇÃO: pacote de teste. Preencha loja\identidade.json e rode de novo antes de enviar.' }
