# craft-common

独立公共基础包仓库。四个包各自可单独发布：

| 包 | 职责 |
|---|---|
| `craft-common-base` | 契约、校验、digest、scope、检索原语 |
| `craft-common-log` | 无内容遥测、评测与 OTLP 观测 SDK |
| `craft-common-settings` | 共享的模型配置 schema 与可替换的设置来源（本地 JSON，未来可远端） |
| `craft-common-store-local` | 版本化 SQLite / Markdown 本地持久化 |
| `craft-common-ontology` | Knowledge / Memory / Experience 共用的六个概念分类与写入校验 |

## 依赖方向

```text
craft-common-store-local  (无内部依赖)
        ↑
craft-common-base
        ↑
craft-common-log

craft-common-ontology     (无内部依赖)
craft-common-settings → craft-common-base + craft-common-store-local
```

`craft-capability` 与 `craft` 内核依赖这些包；本仓库不依赖任何
capability 或 core 源码，因此不存在循环依赖。

## 验证

```text
pnpm install
node node_modules/.pnpm/typescript@6.0.3/node_modules/typescript/bin/tsc --noEmit -p craft-common-base/tsconfig.json
node node_modules/.pnpm/typescript@6.0.3/node_modules/typescript/bin/tsc --noEmit -p craft-common-log/tsconfig.json
node node_modules/.pnpm/typescript@6.0.3/node_modules/typescript/bin/tsc --noEmit -p craft-common-store-local/tsconfig.json
node node_modules/.pnpm/typescript@6.0.3/node_modules/typescript/bin/tsc --noEmit -p craft-common-ontology/tsconfig.json
```

### 单元测试

```text
node scripts/run-package-tests.mjs         # 根：依次跑四个包各自的 test 脚本
node --experimental-strip-types --test "tests/**/*.test.ts"   # 单包，在该包目录下
```

`pnpm test` / `pnpm run test:coverage` 等价于第一条命令（`test:coverage` 之所以是同一个入口，是因为覆盖率阈值写在 `craft-common-ontology` 自己的 `test` 脚本里，聚合器原样执行它）。

`scripts/run-package-tests.mjs` 从 `pnpm-workspace.yaml` 读包列表，逐包执行该包自己的 `test` 脚本并汇总结果。包没有 `test` 脚本、退出非 0、或报告 0 个测试都算失败——测试文件没有入口执行时正是这种表现。glob 一律写成加引号的 `"tests/**/*.test.ts"`，由 Node 自己展开（Windows 的 `cmd.exe` 不展开 `**`）。

门禁细节与实测数字记录在 `craft` 仓库的 `docs/standards/quality-tooling.md`「craft-common 单元测试门禁」一节。

### 覆盖率清单门禁

```text
pnpm run test:coverage:inventory      # Windows: py scripts/coverage-inventory.py
```

该门禁要求每个包的每个源文件都在 `scripts/coverage-inventory.py` 的 `TRACKED` 里登记，并达到 100% 行/函数/分支覆盖；目录缺失、源文件未登记、覆盖记录无法归属、零文件扫描一律失败。

**当前状态**：`craft-common-base`、`craft-common-log`、`craft-common-ontology` 已完整；`craft-common-store-local` 仍有历史覆盖率缺口（8 个文件），因此该门禁**暂不接入默认 `test` 链**——它现在能失败，接入即红。补齐 store-local 的测试后再把它并入默认链。

