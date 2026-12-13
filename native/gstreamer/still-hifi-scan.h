#ifndef STILL_HIFI_SCAN_H
#define STILL_HIFI_SCAN_H

#define STILL_HIFI_SCAN_ARGUMENT "--hifi-scan-v1"

/* Dedicated process mode, called before normal playback initialization.
 * Stdin: one tab-delimited ASCII line, file URI / witness / start ns / stop ns /
 * requested SRC rate (0 follows the source).
 * Stdout: one JSON metadata line followed by interleaved S32LE or F64LE.
 * Read through successful process exit before accepting any data. */
int still_hifi_scan_main(void);

#endif
