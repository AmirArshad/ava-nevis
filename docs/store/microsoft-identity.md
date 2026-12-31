# Microsoft Store MSIX Identity Values (Template)

> **Privacy & Security Notice:** Keep real Partner Center publisher identifiers, personal contact details, and local signing material out of Git unless explicitly intended for public manifest packaging. Supply environment variables locally or via GitHub Actions secrets during MSIX builds.

## Where to Capture Values in Microsoft Partner Center

1. Sign in with the dedicated product support account (`support@avanevis.com`) at `https://storedeveloper.microsoft.com` (free individual developer registration flow).
2. Navigate to **Apps and games → New product → MSIX or PWA app** and reserve the name **`AvaNevis`** (reservations are held for 3 months; reserve only when the MSIX build is nearly ready).
3. Open **Product management → Product Identity** for the reserved product and copy the exact values below.

## Identity Field Mapping

| Partner Center Field | MSIX `AppxManifest.xml` Location | Build Env Variable | Placeholder Value |
|---|---|---|---|
| **Package/Identity/Name** | `<Identity Name="..." />` | `MSIX_IDENTITY_NAME` | `<PARTNER_CENTER_IDENTITY_NAME>` |
| **Package/Identity/Publisher** | `<Identity Publisher="..." />` | `MSIX_PUBLISHER` | `<CN=PARTNER_CENTER_PUBLISHER_GUID>` |
| **Package/Properties/PublisherDisplayName** | `<PublisherDisplayName>...</PublisherDisplayName>` | `MSIX_PUBLISHER_DISPLAY_NAME` | `<PARTNER_CENTER_PUBLISHER_DISPLAY_NAME>` |
| **Package Family Name (PFN)** | Informational / protocol & store reference | *(not written to manifest)* | `<PARTNER_CENTER_PFN>` |

## Packaging Rules

- **Version format:** Four numbers; the first cannot be 0 and the last must be 0. The build counts one higher in the first place, for the Store only: AvaNevis `0.5.7` is `1.5.7.0` and `1.0.0` will be `2.0.0.0`.
- **Application ID:** Keep stable once first published (e.g., `AvaNevis`).
- **Privacy policy URL:** Enter `https://avanevis.com/privacy.html` under Partner Center’s privacy policy and support information. Verify it in the submission preview.
- **Signing:** Microsoft Store re-signs submitted MSIX packages during certification. Local test-install builds may use a disposable local self-signed test certificate (never committed to Git). Sign the finished `.msix`: with `WIN_CSC_LINK` or `CSC_LINK` set, electron-builder also signs the bundled llama.cpp programs, and `verify:msix` then refuses them as changed.
- **Direct NSIS parity:** Keep the direct-download `nsis` target (`com.avanevis.app`) independent of MSIX identity settings so existing direct installers and `electron-updater` feeds remain unchanged.
