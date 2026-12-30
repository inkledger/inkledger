// Settings › Repositories in the browser: what its tests do again and again.
import { answered, atRest } from "../harness.mjs";

export const TITLE = "Repositories on the server";
export const TOKEN = "not-a-real-token-0001";

/** The page with no repository yet: the group it is all in. */
export async function openRepos(page, base) {
  await page.goto(base + "/settings/repositories");
  const group = page.getByRole("region", { name: TITLE });
  await group.getByText("No repository yet").waitFor();
  await atRest(page);
  return group;
}

/** Something of a repository's own menu. */
export async function manage(page, group, name, item) {
  await group.getByRole("button", { name: `Manage the repository ${name}` }).click();
  await page.getByRole("menuitem", { name: item }).click();
}

/** Adds a repository reached over https with a token or a password, at https://10.0.0.7/team/<name>.git. */
export async function addOverHttps(page, group, name, access = "token") {
  await group.getByRole("button", { name: "Add a repository" }).click();
  const add = page.getByRole("dialog", { name: "Add a repository" });
  await add.getByRole("radio", { name: access === "password" ? "User and password" : "HTTPS token" }).click();
  await add.getByLabel("Address").fill(`https://10.0.0.7/team/${name.toLowerCase()}.git`);
  await add.getByLabel("Name", { exact: true }).fill(name);
  if (access === "password") await add.getByLabel("User", { exact: true }).fill("reader");
  await add.getByLabel(access === "password" ? "Password" : "Token", { exact: true }).fill(TOKEN);
  const created = answered(page, "ai.repos.create");
  await add.getByRole("button", { name: "Add", exact: true }).click();
  await created;
  await add.waitFor({ state: "detached" });
}

const firstRole = readers => readers.getByRole("group", { name: "Roles" }).getByRole("checkbox").first().click();

/** From a new repository's next step: who reads it, ticked by `tick` in its dialog, and saved. */
export async function chooseReaders(page, group, name, tick = firstRole) {
  await group.getByRole("button", { name: `Choose who reads it… (${name})` }).click();
  const readers = page.getByRole("dialog", { name: `Who reads “${name}”` });
  await tick(readers);
  const saved = answered(page, "ai.repos.setAccess");
  await readers.getByRole("button", { name: "Save" }).click();
  await saved;
  await readers.waitFor({ state: "detached" });
}
