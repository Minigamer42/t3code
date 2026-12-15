import { expect } from "e2e";

import { T3_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { makeState, runPromise, test, WEB } from "./t3.ts";

test(
  "New thread in a repository prefers its root over an earlier subfolder project",
  WEB,
  async ({ t3, app, screen }) => {
    const fixture = await t3.project("fixture", { "repo/plugin/README.md": "Plugin\n" });
    const project = `${fixture}/repo`;
    const { cli } = makeState(T3_HOME);
    const git = (args: ReadonlyArray<string>) => runPromise(run("git", args, { cwd: project }));
    await git(["init", "--quiet", "--initial-branch=main"]);
    await runPromise(
      run("git", ["remote", "add", "origin", "https://git.example.invalid/scenario/repo.git"], {
        cwd: project,
      }),
    );
    await git(["add", "--all"]);
    await git([
      "-c",
      "user.name=Scenario",
      "-c",
      "user.email=scenario@example.invalid",
      "commit",
      "--quiet",
      "--message",
      "Initial commit",
    ]);
    await runPromise(cli(["project", "add", `${project}/plugin`, "--title", "Plugin"]));
    await runPromise(cli(["project", "add", project, "--title", "Repo root"]));
    const other = await t3.project("other");
    const thread = await t3.thread({ project: other, title: "Context", messages: ["Start"] });
    await t3.open(thread);
    await screen.getByRole("button", "New thread", { exact: true }).tap();
    const repository = screen.getByRole("option", /scenario\/repo/);
    await repository.tap();
    await app.screenshot("new-repository-thread");
    await expect(screen.getByRole("heading", /What should we build/)).toHaveText(/Repo root/);
  },
);
