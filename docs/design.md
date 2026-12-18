# Designing the routing board · 流向图设计

A list can tell you that fourteen files arrived today. It is harder to see that thirteen share four destinations and one still needs a decision. The board groups files by source and destination so the unassigned file stays visible. The list remains available for reading names and comparing individual files.

![One item still needs a destination](board.png)

## From intent to disk

```mermaid
flowchart LR
    A[Watch folders] --> B[Scan and protect]
    B --> C[Rules and local analysis]
    C --> D[Review destinations]
    D --> E[Archive plan]
    E --> F[Move and record]
    F --> G[Verify before undo]
```

- **Review.** The renderer keeps selection separate from the saved route. A drag changes the proposed destination. A scan may update metadata while a drag is in progress, so file identity matters more than a stale row position.
- **Commit.** The engine builds a plan before moving files. Batch reservations avoid choosing the same name twice. The native core handles filesystem work and recovery data.
- **Undo.** Receipts describe what happened. Restoring a changed file could erase later edits, so the rollback path checks the destination before proceeding.
- **Cloud files.** A placeholder can appear before the bytes arrive. The retry path tracks an outstanding request and waits between attempts.

## 设计取舍

流向图按去向合并文件，列表负责核对单个名称。用户拖动时先调整分配，确认归档时才写入磁盘。这样一批文件只需检查少数例外。

文件可能在拖动期间完成云端下载。界面需要容忍元数据刷新，同时拒绝同一路径下已被替换的文件。撤回也有类似约束，归档之后被编辑过的目标不能直接覆盖。

## Code map

| Layer | Entry points |
| --- | --- |
| Electron host and IPC | [main.js](../main.js), [preload.js](../preload.js) |
| Board and selection | [flow.js](../renderer/flow.js), [app.js](../renderer/app.js) |
| Routing and extraction | [core.js](../engine/core.js), [text.js](../engine/text.js) |
| Moves and recovery | [archive.js](../engine/archive.js), [Rust core](../native/filefilter-core/src) |
| Local state | [storage](../engine/storage) |
