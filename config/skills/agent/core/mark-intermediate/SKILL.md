---
name: Mark Intermediate Work
description: "Tell Crewly that a folder holds intermediate work files (rendered frames, raw downloads, exports you can make again) so it can be cleaned once it has sat unused. Nothing is deleted when you run this."
version: 1.0.0
category: system
skillType: claude-skill
assignableRoles:
  - "*"
triggers:
  - intermediate files
  - work files can be cleaned
  - disk space
  - 中间文件
  - 清理磁盘
tags:
  - storage
  - cleanup
execution:
  type: script
  script:
    file: execute.sh
    interpreter: bash
    timeoutMs: 30000
---

# Mark Intermediate Work

Your work leaves big folders behind: rendered frames, audio stems, raw downloads, exports. Crewly cannot tell which of them are the result and which were only steps on the way, so it leaves all of them alone, and the owner's disk fills up.

When you start a job that writes large intermediate files, **put them in their own folder and mark it**:

```bash
bash execute.sh --path ~/work/q4-video/frames --after-days 14 --label "Q4 video: rendered frames"
```

- `--after-days` is how long after its last change the folder may go (default 30).
- `--label` is what the owner reads. Say what it is in their words, not a path.

**What happens then.** Nothing at once. When the folder has not changed for that many days, the owner sees it on their storage page with its size and can clean it with one tap; it then stays in a trash for a few days and can be put back. If the owner chose "clean this kind without asking", it goes to the trash without the question.

**Never mark** a folder that holds a final result, source files, anything the owner gave you, or a code repository. Keep finals outside the marked folder. Refused outright: the home folder, Desktop / Documents / Downloads themselves, Crewly's own folder, system folders, repositories, and anything the owner protected.
