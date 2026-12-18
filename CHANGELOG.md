# Development history · 迭代记录

This timeline uses source snapshot dates and regression tests. Dates indicate when relevant files were last edited in the source collection. They do not establish release dates. The source checkout had no commits to import.

| Snapshot | Design decisions and evidence |
| --- | --- |
| 2026-11-11 | Separate settings, events and state. Keep an invalid configuration intact so recovery cannot silently discard user changes. [Storage](engine/storage) |
| 2026-12-02–03 | Move document extraction into a separate process, add native text handling and support an optional local embedding model. [Extraction](engine/text.js) · [Native implementation](native/filefilter-core/src) |
| 2026-12-07 | Separate suggestions from archive operations. Use move plans and receipts to handle name collisions and undo. [Archive](engine/archive.js) · [Tests](tests/safety.test.js) |
| 2026-12-15 | Refine the routing board, destination picker and retry behavior for cloud placeholders. [Board](renderer/flow.js) · [Retry policy](engine/cloud-retry.js) |
| 2026-12-19 | Prepare a clean public tree with isolated support storage, generic rules, manual archiving and synthetic test fixtures. [Defaults](engine/default-config.json) · [Public tests](tests/public.test.js) |

## 版本脉络

开发重点从配置与记录分离，逐步转向本地识别、批量归档、可撤回操作以及云端文件的拖动稳定性。公开版单独建立数据目录，移除了个人规则和旧素材。上表按源文件修改时间和测试整理，未补造历史提交或版本号。
