// A window opened before another administrator's change, in the browser: refused, said, nothing typed is lost.
import { test } from "node:test";
import assert from "node:assert/strict";
import { answered, atRest, until, withApp } from "./harness.mjs";

const TITLE = "Repositories on the server";
const TOKEN = "not-a-real-token-0001";
const SHOTS = process.env.SHOTS;
const manage = async (page, group, name, item) => {
  await group.getByRole("button", { name: `Manage the repository ${name}` }).click();
  await page.getByRole("menuitem", { name: item }).click();
};

for (const [view, colorScheme] of [[{ width: 1280, height: 900 }, "dark"], [{ width: 320, height: 640 }, "light"]])
  test(`a window older than the repository it edits, at ${view.width}, ${colorScheme}`, () =>
    withApp({ viewport: view, env: { PROVIDERS_READ_ONLY: "1" } }, async ({ page, base, db }) => {
      const shot = async name => {
        // Nothing runs past the dialog.
        assert.deepEqual(await page.locator('[role="dialog"], [role="alertdialog"]').evaluateAll(all => all.map(d => d.scrollWidth - d.clientWidth)), [0]);
        await (SHOTS ? page.screenshot({ path: `${SHOTS}/${name}-${view.width}.png` }) : undefined);
      };
      await page.emulateMedia({ colorScheme });
      await page.goto(base + "/settings/repositories");
      const group = page.getByRole("region", { name: TITLE });
      await group.getByText("No repository yet").waitFor();
      await atRest(page);
      await group.getByRole("button", { name: "Add a repository" }).click();
      const add = page.getByRole("dialog", { name: "Add a repository" });
      await add.getByRole("radio", { name: "HTTPS token" }).click();
      await add.getByLabel("Address").fill("https://10.0.0.7/team/shop.git");
      await add.getByLabel("Name", { exact: true }).fill("Shop");
      await add.getByLabel("Token", { exact: true }).fill(TOKEN);
      await add.getByRole("button", { name: "Add", exact: true }).click();
      await add.waitFor({ state: "detached" });
      await atRest(page);
      const row = async () => (await db.q("SELECT name, url, branch, sealed_secret FROM ai_repositories"))[0];

      // An edit: the name typed stays, the branch chosen by someone else is shown and kept.
      await manage(page, group, "Shop", "Name, address, branch…");
      const edit = page.getByRole("dialog", { name: "Repository “Shop”" });
      await edit.getByLabel("Name", { exact: true }).fill("Shop app");
      await db.q("UPDATE ai_repositories SET branch = 'release'");
      let refused = answered(page, "ai.repos.update");
      await edit.getByRole("button", { name: "Save" }).click();
      assert.equal((await refused).status(), 409);
      await edit.getByRole("alert").getByText(/Someone changed this repository meanwhile and nothing was saved/).waitFor();
      await edit.getByRole("list", { name: "What is different now" }).getByText("Branch: release").waitFor();
      assert.equal(await edit.getByLabel("Name", { exact: true }).inputValue(), "Shop app");
      assert.equal(await edit.getByLabel("Branch").inputValue(), "release");
      assert.equal((await row()).name, "Shop");
      await shot("edit");
      await edit.getByRole("button", { name: "Save" }).click();
      await edit.waitFor({ state: "detached" });
      await atRest(page);
      assert.deepEqual([(await row()).name, (await row()).branch], ["Shop app", "release"]);

      // A token typed for one host: cleared when the repository is on another now, never sealed for it.
      await manage(page, group, "Shop app", "Replace the token…");
      const rotate = page.getByRole("dialog", { name: "Replace the access of “Shop app”" });
      await rotate.getByLabel("Token", { exact: true }).fill("not-a-real-token-0002");
      const { sealed_secret: kept } = await row();
      await db.q("UPDATE ai_repositories SET host = '10.0.0.66', url = 'https://10.0.0.66/team/shop.git'");
      refused = answered(page, "ai.repos.rotateKey");
      await rotate.getByRole("button", { name: "Replace" }).click();
      assert.equal((await refused).status(), 409);
      await rotate.getByText("Address: https://10.0.0.66/team/shop.git").waitFor();
      await rotate.getByText(/it was cleared/).waitFor();
      await until(() => rotate.getByLabel("Token", { exact: true }).inputValue(), v => v === "");
      assert.equal(await rotate.getByRole("button", { name: "Replace" }).isDisabled(), true);
      assert.equal((await row()).sealed_secret, kept);
      await shot("rotate");
      await rotate.getByLabel("Token", { exact: true }).fill("not-a-real-token-0003");
      await rotate.getByRole("button", { name: "Replace" }).click();
      await rotate.waitFor({ state: "detached" });
      await atRest(page);
      assert.notEqual((await row()).sealed_secret, kept);

      // A removal confirmed for what it was: asked again on what it is.
      await manage(page, group, "Shop app", "Remove…");
      const remove = page.getByRole("alertdialog", { name: "Remove the repository “Shop app”?" });
      await db.q("UPDATE ai_repositories SET branch = 'main'");
      refused = answered(page, "ai.repos.delete");
      await remove.getByRole("button", { name: "Remove repository" }).click();
      assert.equal((await refused).status(), 409);
      await remove.getByText("Branch: main").waitFor();
      assert.ok(await row());
      await shot("remove");
      await remove.getByRole("button", { name: "Remove repository" }).click();
      await remove.waitFor({ state: "detached" });
      await group.getByText("No repository yet").waitFor();
      assert.equal(await row(), undefined);
    }));
