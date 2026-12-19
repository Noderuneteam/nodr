---
layout: ../../layouts/Docs.astro
title: "Give an agent a list of tasks"
description: "The task board: write tasks, close your laptop, then look through the changes one by one."
---

The task board is a page on a machine you rent. You write down what should be done, and a coding agent works through the list while you’re away. Each task gets a git branch of its own, and your project only changes when you accept it.

## Set it up

1. Make [a key for the AI](/ai#keys) with a daily limit you are fine with. The board can’t spend more than that in a day.
2. [Rent a machine](/machines) and choose **Task board for a coding agent**. The smallest agent box is enough for most projects.
3. Log in with the SSH command and wait until `noderune` says it’s ready. It also shows your link to the board.
4. On your own computer, run the second command from the machines page and keep that window open:

   ```bash
   ssh -N -L 8720:127.0.0.1:8720 -p 40022 root@203.0.113.7
   ```

5. Open the link and paste your key.

The link works only on your computer and only while that window is open. Keep it to yourself: whoever has it and can reach the machine can give the agent work.

## Add a project

Paste the `https://` address of a repository, or type a name to start an empty project. For a private repository, log in to git on the machine first, for example with a deploy key for that one repository. Everything in `/root/work` that is a git repository shows up in the list.

## Write a task

Say what should be different at the end and how to check it. “Add a dark mode, and make sure the tests pass” works better than “improve the design”. Nobody can answer the agent’s questions, so it decides for itself and writes down what it decided.

Tasks run one after another. You can close the laptop: the board goes on until the list is empty or the machine ends.

## Look through the work

Open a task to see every file it read, every command it ran and what it changed. Then you can:

- **Accept the changes**, which merges the branch into your project on the machine.
- **Ask for more.** It goes on where it stopped.
- **Download as a patch** and apply it at home with `git am`.
- **Throw away** the branch and everything on it.

If two tasks changed the same lines, the second one is refused and your project stays as it was.

## Take it home

**Accepted work is still only on that machine, and its disk is deleted when the rental ends.** Push it with `git push` from `/root/work/your-project`, or download the patches before that. The board can’t do this for you.

## What it costs

Two things: the minutes of the machine, also while the agent has nothing to do, and the AI at [the listed prices](/ai#prices). Each task shows what its AI cost. In our tests, a small fix with a test came to one or two cents. Big projects and long tasks cost more.

## What to know first

- **The agent can do anything on that machine.** It runs commands without asking. Don’t put wallet keys or passwords there that you can’t afford to lose, and only add projects you trust.
- It can be wrong and sound sure. Read the changes before you accept them.
- The list, your code and the results stay on the machine. What the agent sends to the AI, which includes parts of your code, goes through [our API](/docs/ai-api), which checks the enclave and doesn’t store it.
- The agent is [OpenCode](https://opencode.ai), in the newest version of that moment. We are not connected to its makers.
- The board is [one readable file](/machine/board-1.mjs). Machines check its hash before they run it.
