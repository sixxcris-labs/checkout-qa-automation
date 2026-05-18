import type { JobEvent } from '@checkout-qa/shared';
import { makeEvent as ev } from '../automation/safe-action.js';

type EventSink = (event: JobEvent) => void;

export async function captureFinalStopScreenshot(
  checkpoint: (name: string) => Promise<void>,
  emit: EventSink,
  shouldCapture = true,
): Promise<void> {
  if (shouldCapture) {
    await checkpoint('final-stop-before-place-order');
  }
  emit(
    ev(
      'artifact.final_stop_screenshot',
      'Final stop reached before final payment submission.',
      'info',
    ),
  );
}
