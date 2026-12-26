# Signing the Windows installer (SmartScreen)

Right now `Barhomnz_*_x64-setup.exe` is **not Authenticode-signed**, so Windows
SmartScreen shows *“Windows protected your PC — Unknown publisher”* the first
time a shop installs or updates it. That warning is normal for unsigned Tauri
builds, but it trains cashiers to click “Run anyway”, which is not a habit we
want in a shop that handles money.

Paying for a certificate is an external purchase (cards, company documents),
so it is deliberately **not** wired into CI with a fake value. This file is the
exact recipe for the day the certificate exists.

## What to buy (pick one)

| Option | Notes |
| --- | --- |
| **OV / EV code-signing certificate** (Sectigo, DigiCert, GlobalSign, Certera, …) | Works everywhere. EV certificates reduce SmartScreen reputation time the most. Delivered on a hardware token / HSM or as a cloud-signing account. |
| **Azure Trusted Signing** | Microsoft's cheaper monthly service; requires an organisation validated in Azure and a supported country. Signs through a `signTool` command instead of a local PFX. |
| **Reseller** (SSL.com, etc.) | Same certificates, sometimes easier payment from outside the EU/US. |

Do not buy an “SSL certificate” — this is **code signing**, a different product.

## Wire it into Tauri v2 (OV/EV with a PFX or Windows cert store)

1. Import the certificate into the Windows certificate store on the build machine
   (or GitHub Actions runner) under **Personal → Certificates**.
2. Read its thumbprint (no spaces), then add to `src-tauri/tauri.conf.json`:

```json
"bundle": {
  "windows": {
    "certificateThumbprint": "<40-char-thumbprint>",
    "digestAlgorithm": "sha256",
    "timestampUrl": "http://timestamp.digicert.com"
  }
}
```

3. In CI, import the certificate from GitHub secrets before
   `tauri-apps/tauri-action` runs (never commit a `.pfx`/`.p12` or its password):

```yaml
- name: Import code-signing certificate
  if: ${{ secrets.WINDOWS_CERT_PFX_BASE64 != '' }}
  shell: pwsh
  run: |
    $bytes = [Convert]::FromBase64String("${{ secrets.WINDOWS_CERT_PFX_BASE64 }}")
    [IO.File]::WriteAllBytes("$env:RUNNER_TEMP\\cert.pfx", $bytes)
    Import-PfxCertificate -FilePath "$env:RUNNER_TEMP\\cert.pfx" `
      -CertStoreLocation Cert:\\CurrentUser\\My `
      -Password (ConvertTo-SecureString "${{ secrets.WINDOWS_CERT_PASSWORD }}" -AsPlainText -Force)
```

4. Run `npm run app:build` (or push a `v*` tag) and confirm:

```powershell
Get-AuthenticodeSignature .\src-tauri\target\release\bundle\nsis\Barhomnz_*_x64-setup.exe
# Status should be "Valid", SignerCertificate subject = your organisation.
```

## Azure Trusted Signing

Tauri supports a custom signing command. Point `bundle.windows.signCommand` at a
wrapper that calls `TrustedSigning.Client.dll` / the `trusted-signing-cli` tool
with the Azure endpoint, account and certificate profile. Keep the Azure client
secret in GitHub secrets and pass it as an env var only to that step. Re-check
the current command shape in Tauri's *Windows Code Signing* guide before
flipping it on.

## Important details

- **Do not** reuse `TAURI_SIGNING_PRIVATE_KEY` for Authenticode. That key signs
  the **updater** (`latest.json` / `.sig`) and is already configured; the two
  signatures are independent and both are needed for a warning-free update.
- **Timestamping** (`timestampUrl`) matters: without it the signature expires
  with the certificate and old installers stop validating.
- **Reputation** builds over downloads; EV certificates start trusted
  immediately, OV certificates need some installs before SmartScreen stops
  warning.
- Keep the signing certificate/password out of the repository and out of
  screenshots/logs. Rotate the password if it was ever exposed.

## What is already done

- Release workflow builds the signed **updater** artifact (`latest.json`) on
  every `v*` tag.
- Browser E2E smoke + 994 unit tests gate every release before the installer is
  built.
- This document is the only missing piece: purchasing and importing the
  Authenticode certificate.
