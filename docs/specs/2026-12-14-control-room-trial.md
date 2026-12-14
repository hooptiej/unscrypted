# Control room data source trial (#128), 2026-12-14

| Source | Result |
|---|---|
| Docker state from a bridge-network container | Works with the socket mounted. |
| SATA disk health (`smartctl -j -A`) | Works with `--cap-add SYS_RAWIO` and the disk device. |
| NVMe health | Also needs `--cap-add SYS_ADMIN`. Without it: permission denied. |
| TrueNAS API | **Not tried.** Needs a read-only API key created by the owner. |
| Speed test (Cloudflare endpoints) | Reachable, but not steady. |

## Speed figures

- One stream, 50 MB down, three runs: 133, 255 and 284 Mbps. Upload was steady at about 22 Mbps.
- Six streams, 240 MB down, three runs: 241, 387 and 286 Mbps.

Neither meets the plan's "within about 15%" bar, and the line's rated speed was not checked, so it is not
known whether the line, the endpoint or the method varies. Decide the engine before stage 3.

## Consequence for stage 2

The collector needs added capabilities and disk devices, and `smartmontools`, which the unscrypted image
does not have. Either add the package to the image or give the collector its own image, as the spec says.
