import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { computerLinks, type ComputerLinks } from "../../shared/remote-links.ts";
import { RemoteSetupFixture, fixturePendingAdditions } from "./fixture.ts";

function row(result: ComputerLinks): string {
  const marks = result.links.map((link) => (link.state === "ok" ? "o" : link.state === "broken" ? "x" : ".")).join("");
  return `${marks} ${result.links.map((link) => link.reason ?? "-").join(" ")}`;
}

describe("fixture 里每一台、每一条还没加完的：五个环节", () => {
  test("探过之后（同页面打开时）与还没探的时候", () => {
    const setup = new RemoteSetupFixture("full", "full");
    const probed: Record<string, string> = {};
    const unprobed: Record<string, string> = {};
    for (const computer of setup.get().computers) {
      probed[computer.id] = row(computerLinks({ kind: "saved", computer, probe: setup.probe({ id: computer.id }) }));
      unprobed[computer.id] = row(computerLinks({ kind: "saved", computer, probe: null }));
    }
    for (const addition of fixturePendingAdditions()) {
      const probe = setup.probe({ draft: { name: addition.name, ssh: addition.ssh, claudeConfigDir: null } });
      probed[`pending:${addition.name}`] = row(computerLinks({ kind: "pending", addition, probe }));
      unprobed[`pending:${addition.name}`] = row(computerLinks({ kind: "pending", addition, probe: null }));
    }
    assert.deepEqual(probed, {
      gpubox: "ooooo - - - - -",
      labbox: "ooo.o - - - - -",
      "gpu-lab": "xooo. timeout - - - -",
      "mac-mini": "oooox - - - - login-expired",
      studio: "oooox - - - - no-claude",
      "render-box": "ooo.o - - - - login-unknown",
      nas: "ooo.x - - - - no-python3",
      "lab-pc": "ooooo - - - - -",
      nuc: "ooooo - - - - -",
      "edge-box": "ooooo - - - - -",
      "pending:teamhost": "x.... timeout - - - -",
      "pending:newhost-lab": "o.... - - - - -",
      "pending:nokey-box": "oo... - - - - -",
    });
    assert.deepEqual(unprobed, {
      gpubox: "oooo. - - - - -",
      labbox: "ooo.. - - - - -",
      "gpu-lab": "oooo. - - - - -",
      "mac-mini": "oooo. - - - - -",
      studio: "oooo. - - - - -",
      "render-box": "ooo.. - - - - -",
      nas: "ooo.. - - - - -",
      "lab-pc": "oooo. - - - - -",
      nuc: "oooo. - - - - -",
      "edge-box": "oooo. - - - - -",
      "pending:teamhost": "..... - - - - -",
      "pending:newhost-lab": "..... - - - - -",
      "pending:nokey-box": "oo... - - - - -",
    });
  });
});
