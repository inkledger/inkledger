// Settings → Backup, off-site: a number typed last is saved by one press of Save (the press that
// takes the focus from the field), not only by a second one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answered, withApp } from "./harness.mjs";

test("one press of Save keeps a number still being typed", () =>
  withApp({ env: { BACKUP_DIR: mkdtempSync(join(tmpdir(), "ikl-e2e-backups-")) } }, async ({ page, base }) => {
    await page.goto(base + "/settings/backup");
    const offsite = page.locator("#backup-offsite");
    await offsite.getByRole("radio", { name: "restic" }).click();
    const first = answered(page, "backup.offsiteUpdate");
    await offsite.getByRole("button", { name: "Save" }).click();
    await first;
    const save = offsite.getByRole("button", { name: "Save" });
    await page.waitForFunction(() => [...document.querySelectorAll("#backup-offsite button")].some(b => b.textContent === "Save" && b.disabled));

    const daily = offsite.getByLabel("Daily copies to keep");
    await daily.fill("9");
    // A real press, focus still in the field: the pointer goes down on Save as it is drawn now.
    const box = await save.boundingBox();
    assert.ok(box, "Save is on screen");
    const saved = answered(page, "backup.offsiteUpdate", body => body.includes('"keepDaily":9'));
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await saved;
  }));
