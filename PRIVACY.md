# FluentRead privacy policy

FluentRead is an open-source browser extension for bilingual translation and reading assistance. The complete policy is maintained with the user documentation:

- [English policy in this repository](./docs/en/guide/privacy.md) · [Published website](https://read.thinkstu.com/en/guide/privacy)
- [简体中文隐私政策](./docs/guide/privacy.md) · [官网版本](https://read.thinkstu.com/guide/privacy)

The policy explains translation requests, service credentials, local records and retention, optional cloud sync (Google Drive, Microsoft OneDrive, Dropbox, GitHub Gist, Browser Native Sync, WebDAV, and optional open-source, self-hostable [FluentRead Cloud](https://github.com/FluentRead/fluentread-cloud)), encryption boundaries, minimal cloud metadata, email OTP delivery, and how to revoke access or delete your account and data. FluentRead is local-first, requires no account, and makes zero network calls to FluentRead Cloud when unused. When opted in, FluentRead Cloud uses client-side zero-knowledge end-to-end encryption (`PBKDF2-SHA256` 600,000 iterations + 32-byte random salt + `HKDF` + `AES-256-GCM`) for settings and optional opt-in wordbooks or API keys, stores only minimal operational metadata (email address, device/browser name, slot names, ciphertext sizes, and sync timestamps), delivers login/step-up OTPs via Resend (or self-hosted SMTP), and supports 1-click self-serve account and data deletion (`DELETE /v1/account`). GitHub Pages publishes the website from `docs` through the documentation deployment workflow.

FluentRead's use of information received from Google APIs adheres to the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including applicable Limited Use requirements. Google data is used for configuration sync and restoration, not advertising, general-purpose AI training, or unrelated content generation.

For privacy or deletion questions, contact the maintainers through [GitHub Issues](https://github.com/FluentRead/FluentRead/issues) or [email](mailto:a1914493943@gmail.com). Do not post credentials or private content in public reports.
