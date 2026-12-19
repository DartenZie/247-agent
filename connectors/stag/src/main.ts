/**
 * The stag connector: a student's exam terms, enrolled subjects and timetable from the
 * IS/STAG REST web services. Ops only, every one a read; poll `list_exam_terms` with the
 * built-in poller. See README.md.
 */
import { runConnector } from '@247-agent/connector-sdk';

import { createStagApi } from './api.js';
import { parseConfig } from './config.js';
import { fetchStudent, StagOps } from './ops.js';
import { stagTools } from './tools.js';

let ops: StagOps | undefined;

await runConnector({
  version: '0.1.0',
  setup: async (rt) => {
    const config = parseConfig(rt.env.config);
    const api = createStagApi(config);
    // Fails fast on bad credentials or no student role: the process exits non-zero and the
    // supervisor backs off. The error names the cause, never a credential.
    const student = await fetchStudent(api, config);
    ops = new StagOps(api, config, student);
    rt.log(
      `stag: student ${student.os_cislo} (${student.faculty ?? 'faculty unknown'}) at ${config.base_url}`,
    );
  },
  tools: () => {
    const o = ops;
    if (o === undefined) {
      throw new Error('stag: setup did not run');
    }
    return stagTools(o);
  },
});
