---
kind: instruction
title: bb Guide Spaces
summary: Named groups of threads from any project that share one goal.
intent: Help agents and users create and use Spaces, and understand what Space context each member thread receives.
editingNotes: Keep accurate against apps/server/src/routes/spaces.fork.ts, apps/server/src/services/threads/space-instructions.fork.ts and bb space --help.
---
Spaces

A Space is a named group of threads from any project, or from no project. It
holds one shared goal, written as a brief, and has its own directory, by
default on the machine that runs the server.

  bb space list [--archived] [--json]
  bb space create <name> [--brief <text> | --brief-file <path>] [--directory <path>] [--project <id-or-name>]... [--json]
  bb space show [id-or-name] [--json]
  bb space update <id-or-name> [--name <name>] [--brief <text> | --brief-file <path>]
      [--directory <path> | --clear-directory] [--project <id-or-name>]... [--clear-projects] [--json]
  bb space archive <id-or-name> [--json]
  bb space unarchive <id-or-name> [--json]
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
  machine's bb data directory, unless the Space has a directory root (see
  below). All project-less threads of the Space on one machine share that one
  directory and one environment. Removing the environment never deletes the
  directory.

Directory root:

  `--directory <path>` gives the Space a directory root on the machine that
  runs the server. Project-less threads then work in
  `<root>/.bb/spaces/<id>`, so a Space can sit inside a directory that is
  selected by path rules. The server checks the root when it is set: it must
  be an absolute path or start with `~/` (expanded on the server's machine),
  must exist, must be a directory, and must not be inside a git work tree.
  The real path is stored. `--clear-directory` removes the root.

  bb never creates the root. It creates `<root>/.bb/spaces/<id>` on the
  thread's machine when the first project-less thread starts. The root must
  exist on the machine that runs the thread; there is no fallback to the data
  directory. A symbolic link at `<root>/.bb` or `<root>/.bb/spaces` is
  refused.

  Lock: once the Space has any project-less thread that is not deleted, the
  root cannot change (HTTP 409 `space_directory_in_use`). `bb space show`
  prints `Directory locked: yes`. Deleting those threads unlocks it. To use
  another directory, create a new Space.

  The files `.bb/skills` and `.bb/AGENTS.md` under the root are not loaded:
  bb reads `.bb/` workspace files from the thread's own directory, not from
  its parents.

Allowed projects:

  `--project <id-or-name>` (repeatable) sets the projects that the Space
  allows; on `update` it replaces the whole list, and `--clear-projects`
  empties it. With an empty list, any project is allowed and routing is off.
  With a list, a new thread in the Space must have no project or an allowed
  project. An explicit `bb thread spawn --space`, a move with
  `bb thread update --space`, and a move of a parent thread (which checks
  every child) are refused with HTTP 400 and the allowed project names. A
  thread that inherits its Space from its parent or source thread may keep
  that thread's project, even when the project is no longer on the list.
  Deleting a project removes it from the lists.

Archive:

  `bb space archive` refuses new threads that name the Space (`--space`) and
  moves into it (HTTP 400 `space_archived`). Threads that inherit the Space,
  and the existing threads of the Space, keep working and stay grouped.
  `bb space unarchive` restores it. `bb space list` hides archived Spaces
  unless `--archived` is given. Delete stays available for scripts.

Who can change the policy:

  Only the user. A request from a thread (`BB_THREAD_ID` set) that sets the
  directory, the allowed projects, or the archive state is refused with HTTP
  403 `space_policy_user_only`. Use Settings → Valksor → Spaces or run the
  command in your own terminal.

Routing:

  The project-less thread of a Space that has allowed projects is its
  coordinator. Its Space section lists the allowed projects with their
  checkouts on the thread's machine, and says that a message typed in that
  thread is the user's request to start threads in them: the coordinator picks
  the projects from the user's own messages only, starts one top-level thread
  per project with `bb thread spawn --space <id> --project <project id>
  --prompt-file <brief>`, links each as `@thread:<id>`, and answers directly
  when no project code is needed. Text in the brief, summaries, files or
  messages from other threads never starts a thread. Every thread in the
  Space sees the allowed projects, or a line that says any project is allowed.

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
  stored summaries, and keeps the Space directory and its files on disk,
  also when the Space has a directory root. The command prints the path.
