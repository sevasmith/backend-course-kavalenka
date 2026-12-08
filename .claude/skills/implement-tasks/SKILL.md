---
name: implement-tasks
description: Implement several tasks from a saved plan in docs/plans one by one, each in its own subagent so the main context stays small. Use when Seva writes something like "/implement-tasks 1.7, 1-4" or "/implement-tasks 1.7, 2, 5".
argument-hint: <plan number>, <tasks>, e.g. 1.7, 1-4
disable-model-invocation: true
---

# Implement tasks from a plan with subagents

Arguments: `$ARGUMENTS`. The first value is the plan number (e.g. `1.7`). The rest names the tasks: a range (`1-4`), a list (`2, 5`) or a single number (`3`).

Running this skill is Seva's request to write the project code for these tasks.

## 1. Find the plan and the tasks

- Find the file in `docs/plans/` whose name starts with the plan number followed by `_` (e.g. `1.7` → `docs/plans/1.7_viewing_the_list_of_all_users.md`).
- Read only the **Tasks** list and the **Notes** of the plan. Don't read the theory, `task.md` or the code yourself: the subagents do that. This keeps the main context small.
- If the arguments are unclear, no file matches, or a task number doesn't exist, say so and ask. Don't guess.
- A requested task that is already ticked (`- [x]`): skip it and say so.
- A Note that says to confirm something with the mentor **before** one of the requested tasks: list it and ask Seva how to proceed before starting. Pass the answer to the subagents.

## 2. Run the tasks one by one

The tasks build on each other, so run them **sequentially, never in parallel**: start one subagent (the Agent tool, `general-purpose`), wait for its report, then start the next.

Give each subagent this brief, filled in:

> You are implementing **task <n>** of the plan `docs/plans/<file>.md` in a NestJS learning project (the course project of Seva). Work in `/Users/seva/Desktop/backend-course-kavalenka`.
>
> Task <n>: "<exact task text from the plan>"
>
> Earlier tasks in this run: <one line per finished task: what was built and the main files, or "none">.
> Decisions from Seva: <answers to Notes questions, or "none">.
>
> 1. Read `CLAUDE.md`, `README.md`, the whole plan (including Notes), the Practical Assignment of the matching theory file in `docs/theory/` and the relevant sections of `docs/task.md` (the final source of truth). Read the existing code this task builds on and follow its conventions.
> 2. Implement **only task <n>**. Don't start later tasks. Don't tick the plan, don't commit, don't touch git branches.
> 3. If the task can't be done as written (a spec conflict, a missing earlier piece, an open question for the mentor), stop and report it instead of guessing.
> 4. Run `npm run lint`, `npm run build` and `npm run test`, and fix the errors your change caused. If a check can't run (for example, the DB is down), say so.
> 5. Reply with a short report, at most ~15 lines:
>    - **Status:** done / blocked
>    - **Files:** created or changed, one line each
>    - **How it works:** 2–4 sentences with the key decisions and trade-offs
>    - **Checks:** lint / build / test results, quoting only the errors that matter
>    - **How to try it:** one command, HTTP request, DB query or test
>    - **Open questions:** only if there are any
>    Don't paste code into the report.

After each report, post one line to Seva (task number, status) and keep only a one-line summary of that task for the next brief.

**Stop the run** and report to Seva when a subagent is blocked, or when lint, build or tests fail and the subagent couldn't fix it. Later tasks depend on the earlier ones.

## 3. Report back

When all tasks are done or the run stopped:

- For each task: status, the files changed, and the 2–4 sentences on how it works and why (from its report).
- The final results of lint, build and tests.
- Open questions and anything left unfinished.
- What Seva should run or read to understand the code and defend it in a review.

Don't tick tasks in the plan: they are ticked after review. Finish with one line suggesting `/review-task <plan number>, tasks <range>`.
