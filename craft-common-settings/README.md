# craft-common-settings

Shared model configuration and a replaceable settings source for every Craft
runtime (Craft itself, the learning worker and craft-eval).

- `model-config`: the one `CraftModelConfig` shape stored in `settings.json`,
  plus its normalization. It never contains a credential - only the name of the
  environment variable that holds the key.
- `settings-source`: `SettingsSource`, the seam callers read through. The only
  implementation today is `LocalJsonSettingsSource`, which reads the local
  `settings.json` through `craft-common-store-local`; a remote or managed source
  can be added later without changing callers.

Dependency direction: `craft-common-settings` → `craft-common-base` and
`craft-common-store-local`. It does not depend on `craft` or any capability.

```ts
import { craftPaths } from "craft-common-store-local";
import { LocalJsonSettingsSource } from "craft-common-settings/settings-source";
import { normalizeModelConfigs } from "craft-common-settings/model-config";

const source = new LocalJsonSettingsSource(craftPaths().settingsFile);
const models = normalizeModelConfigs((await source.load()).models);
```
