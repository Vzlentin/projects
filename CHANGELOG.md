# Changelog

## [0.2.2](https://github.com/Vzlentin/projects/compare/v0.2.1...v0.2.2) (2026-12-14)


### Features

* **lint:** add one-transaction-per-commit and no-outer-read-in-commit rules ([cdde861](https://github.com/Vzlentin/projects/commit/cdde8611e094894f335756f11b1a08821d7c55e7))
* **lint:** move oxlint rules to tools/oxlint/rules/ and add three local rules ([59c8ae9](https://github.com/Vzlentin/projects/commit/59c8ae98e0b1ff838475be5620437a5a59f735db))


### Bug Fixes

* **lint:** close two no-ts-or-lint-suppression bypasses and share AST helpers ([f64feb9](https://github.com/Vzlentin/projects/commit/f64feb908b0a3c77452029ecd702ef0fc85e2a41))
* **parleys:** show the read-back view under ## Terms in parley show ([3361ceb](https://github.com/Vzlentin/projects/commit/3361ceb25b5de3f35f79ab90038573f6409d89c1))

## [0.2.1](https://github.com/Vzlentin/projects/compare/v0.2.0...v0.2.1) (2026-12-13)


### Features

* **parleys:** add a parley show request that returns the Markdown text ([7ca23cd](https://github.com/Vzlentin/projects/commit/7ca23cd50c1b63639a3c76356f57af23384f0f4e))


### Bug Fixes

* **parley:** drop the say-back rule from the skill ([357f15a](https://github.com/Vzlentin/projects/commit/357f15a82d592f87a9d41095a9d467f0f64f45b7))

## [0.2.0](https://github.com/Vzlentin/projects/compare/v0.1.0...v0.2.0) (2026-12-12)


### ⚠ BREAKING CHANGES

* agents no longer have the thread and rule tools. Children no longer inherit the parley, item, repository and memory tools. In Pi, these tools are only in the projects namespace of codemode.

### Features

* give the project and log tools only to the host agent and through codemode ([1cd1529](https://github.com/Vzlentin/projects/commit/1cd15297fbabe4dc29023fb0d55b828ac7dada43))


### Bug Fixes

* drop the asks of an ended open parley before the parley, and default design_sense ([785f412](https://github.com/Vzlentin/projects/commit/785f412ed823b6276337467a6d599b5ddaf5855e))
* **parleys:** end a parley in one commit that refuses an open ask ([9420b56](https://github.com/Vzlentin/projects/commit/9420b569ca2da947cb0e24ce99a68f77b2dc0799))

## [0.1.0](https://github.com/Vzlentin/projects/compare/v0.0.1...v0.1.0) (2026-12-10)


### ⚠ BREAKING CHANGES

* make the projects entry protocol additive and check it with a schema diff
* **deps:** pin harness 13faa82 and @earendil-works/* 1.8.0
* remove the watch-project watch
* replace the OptMem memory with a read-only search of the host log

### Features

* give each work item at most one repository of the project ([9284bfd](https://github.com/Vzlentin/projects/commit/9284bfd8e97ccb90a6441435fb7b22fc2dc4ddf1))
* make the projects entry protocol additive and check it with a schema diff ([00de366](https://github.com/Vzlentin/projects/commit/00de3664bb9fb7d14b2e5aaefcdc3ff4cb217063))
* print the view of each option of a parley ([df95035](https://github.com/Vzlentin/projects/commit/df95035b28831c76721139f226787a1379cf3db6))
* remove the watch-project watch ([e28aa5d](https://github.com/Vzlentin/projects/commit/e28aa5d30b63425d9593824e8fdd6f785a3d59c6))
* replace the OptMem memory with a read-only search of the host log ([68ca72f](https://github.com/Vzlentin/projects/commit/68ca72fe967e66fda6598e53e29a31126a3db097))
* stop serving the pages of a parley when the parley ends ([fa75e70](https://github.com/Vzlentin/projects/commit/fa75e701512ac4a9cc1dc402b5cb0d5fae00ed11))


### Bug Fixes

* give a new parley an ID that no ask names ([54111e2](https://github.com/Vzlentin/projects/commit/54111e275462fee6064c0e67859f6d67d5bdbfb1))
* give the board digest from the input hook only to the host agent ([cb22eb8](https://github.com/Vzlentin/projects/commit/cb22eb855fc025c7b81c33fa62e51690c75da69c))
* name the projects parley commands in the parley texts ([15fa9eb](https://github.com/Vzlentin/projects/commit/15fa9eb3392dd1dbecde8f083c31ca438fa1ccdf))


### Build System

* **deps:** pin harness 13faa82 and @earendil-works/* 1.8.0 ([832fcfc](https://github.com/Vzlentin/projects/commit/832fcfc52fbc52f8f632e2107b114bd9ffd88d0e))

## 0.0.1 (2026-11-30)


### ⚠ BREAKING CHANGES

* StoreTx.setLast is removed, StoreTx.addThread takes no last, and StoreTx.removeMessage takes the message in place of its ID. A store file last is not loaded. A durable.sqlite made before this change keeps its project_thread.last column, but no code reads or writes it.
* the project store is in the project_ tables of durable.sqlite, and project.sqlite is no longer read. A host that has only a project.sqlite starts with an empty board. To keep its lists, export them to a store file and run projects store load before the first start.
* the gate and held requests are gone, and Pi sessions run their tool calls with no gate. projects store load reads only store files of version 3.
* a host that starts with a store.json and no project.sqlite starts with an empty store. To load the file, run projects store load.

### Features

* add the project memory and the memory tool to the projects entry ([c39db8d](https://github.com/Vzlentin/projects/commit/c39db8d4358ef4c9fd082bf7679a1eb75bfe74fc))
* add the projects CLI with rule, item, parley and store load ([6ea156d](https://github.com/Vzlentin/projects/commit/6ea156d2f7de2140f70b4e833c7d3372128002a1))
* add the projects entry with its protocol, store, tools, gate and digest ([9f4fa95](https://github.com/Vzlentin/projects/commit/9f4fa95b584cb537ef80ce745727c010dcb37378))
* compute the last day of a thread from its messages ([a67396f](https://github.com/Vzlentin/projects/commit/a67396f491b81bfe994f6e85bf8369de0ac55149))
* delete the store.json import at the first start ([200589d](https://github.com/Vzlentin/projects/commit/200589d18c8a071f3c794a08255c962c521de5e2))
* keep the project store in durable.sqlite, in project_ tables on the handle of the host ([bd6f2ef](https://github.com/Vzlentin/projects/commit/bd6f2ef090c1795c9876e22bdeef3e3e71325cdb))
* make an open parley with a round that has a new slug and no asks ([cbdfff7](https://github.com/Vzlentin/projects/commit/cbdfff729330d36a8a0a5fc4b8b717ba0cf75d56))
* **pi:** add pi-projects with the project tools, /rules, the gate, memory, /drafts and the parley skill ([cbb133d](https://github.com/Vzlentin/projects/commit/cbb133d5fb8d3c9ad3b88ba3b3b7c2d13899a1e8))
* print a parley round in one shape, with a context text and a view for each call ([ee5ee4f](https://github.com/Vzlentin/projects/commit/ee5ee4f14a61090c701b470136663aa5cb04240b))
* remove the gate and the held actions ([59da734](https://github.com/Vzlentin/projects/commit/59da734528261abc2ea61b13e1c7207e74a8d2fe))
* replace an ask through the harness handle, and end an open parley as dropped ([6512345](https://github.com/Vzlentin/projects/commit/6512345573c006dabbe76b6f95af7baae9fc34cf))
* replace an open ask in a round, and record a rule from the words of the user ([3b9acde](https://github.com/Vzlentin/projects/commit/3b9acde427eed76d21f4526855a2a813c9f52943))


### Bug Fixes

* give a run of a contract its goal and terms, not the raw words of the user ([9ab6118](https://github.com/Vzlentin/projects/commit/9ab611831dc84f347690554bcbc5e2511ddd5199))
* load only the project lists with store load ([2512703](https://github.com/Vzlentin/projects/commit/251270313aeea108d740acb28aa5396d8267dd39))


### Miscellaneous Chores

* release 0.0.1 first ([bbc3892](https://github.com/Vzlentin/projects/commit/bbc3892a0925dfb1021841d362a7313beec08f42))
