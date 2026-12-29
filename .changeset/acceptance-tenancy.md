---
"@strutvane/settings": patch
---

Fix tenancy detection in teams apps made by `npm create strutvane --teams` (acceptance A-15, A-16). Their `config/tenancy.ts` is written as JSON (`"enabled": true`), which the installer read as "tenancy off": it printed "Tenancy is off, so no tenant_settings table was added", and installing again with `--tenancy` kept that migration. The installer now reads quoted and bare keys (comments ignored), refuses when the file sets tenancy in code it can't read (answer `--tenancy` or `--no-tenancy`), and, when installing again over a migration that doesn't match the app's tenancy, stops before changing anything with the exact fix.
