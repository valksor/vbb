---
kind: instruction
title: bb Guide Spaces
summary: Named groups of threads from any project that share one goal.
intent: Help agents and users create and use Spaces, and understand what Space context each member thread receives.
editingNotes: Keep accurate against apps/server/src/routes/spaces.fork.ts, apps/server/src/services/threads/space-instructions.fork.ts and bb space --help.
---
Spaces

A Space is a named group of threads from any project, or from no project. It
holds one shared goal, written as a brief, and has its own directory on the
machine that runs the server.

  bb space list [--json]
  bb space create <name> [--brief <text> | --brief-file <path>] [--json]
  bb space show [id-or-name] [--json]
  bb space update <id-or-name> [--name <name>] [--brief <text> | --brief-file <path>] [--json]
  bb space delete <id-or-name> [--json]

  bb thread spawn --space <id-or-name> ...
  bb thread update [id] --space <id-or-name|none>
  bb thread list --space <id-or-name>

Names and ids are both accepted. `bb space show` with no argument shows the
Space of the current thread; it fails when that thread is not in a Space. The
brief holds at most 20000 characters. `--brief-file -` reads stdin.

Which Space a new thread gets:

  An explicit `--space` (SDK `spaceId`) wins, and the Space must exist.
  Otherwise a child thread (`--parent-thread`) takes its parent's Space, and a
  fork or handoff takes its source thread's Space. A thread with neither has
  no Space. `bb thread update --space none` removes a thread from its Space,
  except a thread without a project (see below). Moving a thread into or out
  of a Space also moves all its child threads, and removes their stored
  summaries. `bb status` prints the Space of the current thread.

Threads without a project:

  `bb thread spawn --space <id-or-name>` with no project runs in the Space
  directory: bb gives the thread the `space-workspace` environment. An
  explicit `--environment`, `--new-environment`, `--machine` or
  `--environment-provider` is never replaced. The working directory is
  `<data dir>/spaces/<id>` on the thread's machine, where `<data dir>` is that
  machine's bb data directory. All project-less threads of the Space on one
  machine share that one directory and one environment. Removing the
  environment never deletes the directory.

What every thread in a Space receives:

  When a session starts, the thread's instructions gain one section with the
  Space name, id and directory on the thread's machine, the brief, and up to 50
  other threads of the Space (id, title, project, status), most recently
  updated first and including archived ones. Up to 20 of those lines carry a
  model-generated summary of at most 600 characters. The titles and summaries
  are marked as untrusted context, not instructions, and heading markers and
  code fences are removed from them.

  The section is a snapshot from the session start. Run `bb space show` for the
  current brief, threads and summaries, and `bb thread log <id>` or
  `bb thread output <id>` to read another thread.

  Space context (the brief, thread titles, summaries and Space memories) is
  shared with every thread in the Space, whatever its project or provider. Put
  nothing in a Space that a thread in it should not see.

  Space memories: `bb memory add --scope space ...` saves a memory that every
  thread of the current Space reads in its memory catalog.

Summaries:

  After each turn of a thread in a Space, bb makes one model call that writes a
  summary of the thread's latest result. The call sends the thread title and
  the text of the final assistant reply (at most 8000 characters), never tool
  output, to the AI service chosen for the `space-summary` task. That is one
  model call per finished turn. The call is skipped when the thread has no
  final reply or when the title and reply are the same as for the stored
  summary. Other threads in the Space receive the summary through the section
  above, and `bb space show` lists it. Summaries are labelled model-generated,
  and a thread's summary is deleted when the thread leaves the Space or the
  Space is deleted.

  Turn summaries off with `bb settings ai-services set space-summary off`, or
  in Settings → AI services. `bb settings ai-services set space-summary
  <automatic|service-id>` turns them on or picks the service.

Who can edit the brief:

  The user and agents in the Space. An edit made from a thread (`bb space
  update` with BB_THREAD_ID set) is refused when the text contains invisible
  or bidirectional control characters, a role-like prompt tag, a prompt
  injection phrase, a private key, a token, or a credential assignment. The
  same text written from the app or from outside a thread is accepted.
  `bb space show` prints who last edited the brief: a thread id, or user.

Threads without a project:

  A thread with no project that works in its Space directory can neither move
  to another Space nor leave its Space, because its working directory belongs
  to the Space it started in. The same rule applies to a move of a parent
  thread: when any of its child threads is such a thread, the whole move is
  refused and nothing changes. Threads that belong to a project move freely.

Deleting a Space:

  `bb space delete` puts its threads back in their projects, deletes their
  stored summaries, and keeps the Space directory and its files on disk. The
  command prints the path.
