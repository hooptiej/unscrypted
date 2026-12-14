import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSmart, readDisks } from "../../src/collector/disks";

const attr = (id: number, value: number) => ({ id, raw: { value } });
const sata = (moved: number, pending: number, passed = true) => JSON.stringify({
  serial_number: "ABCD1234", model_name: "Model", temperature: { current: 40 },
  ata_smart_attributes: { table: [attr(5, moved), attr(197, pending)] },
  ata_smart_self_test_log: { standard: { table: [{ status: { string: passed ? "Completed without error" : "Completed: read failure", passed } }] } },
});

test("grades a SATA disk", () => {
  assert.equal(parseSmart("/dev/sda", sata(0, 0)).state, "ok");
  assert.equal(parseSmart("/dev/sda", sata(5, 0)).state, "warn");
  const bad = parseSmart("/dev/sda", sata(0, 16));
  assert.deepEqual([bad.state, bad.unreadable, bad.tail], ["bad", 16, "1234"]);
  assert.equal(parseSmart("/dev/sda", sata(0, 0, false)).state, "bad");
});

test("reads an NVMe disk", () => {
  const d = parseSmart("/dev/nvme0n1", JSON.stringify({ serial_number: "XY99", model_name: "N", temperature: { current: 30 },
    nvme_smart_health_information_log: { media_errors: 0, critical_warning: 0 } }));
  assert.deepEqual([d.state, d.moved, d.temperature], ["ok", null, 30]);
});

test("a disk that can't be read says why and is not ok", async () => {
  const [d] = await readDisks(["/dev/sdz"], async () => JSON.stringify({ smartctl: { messages: [{ string: "Permission denied" }] } }));
  assert.equal(d.state, "warn");
  assert.match(d.error!, /Permission denied/);
});
