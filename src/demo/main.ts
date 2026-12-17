// The static demo's entry (vite.demo.config.ts): the recording first, then the clock moved to the
// recorded afternoon of this week, then the app itself.
import { demoMoment, installDemoClock } from "./clock";
import { showDemoNotice } from "./notice";
import { loadRecording, type Recording } from "./store";

const recording = (await (await fetch(`${import.meta.env.BASE_URL}demo-fixtures.json`)).json()) as Recording;
const moment = demoMoment(recording.recordedAt, recording.offsetMinutes);
loadRecording(recording, moment.shift);
installDemoClock(moment.offset);
await import("../main");
showDemoNotice();
