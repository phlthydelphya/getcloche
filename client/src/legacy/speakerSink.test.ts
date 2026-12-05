import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { routeToSpeaker } from './speakerSink';

// jsdom has no setSinkId; the tests give the prototype one and take it away again.
const proto = HTMLMediaElement.prototype as unknown as { setSinkId?: (id: string) => Promise<void> };
const unsetSink = () => { delete proto.setSinkId; };
let sink: ReturnType<typeof vi.fn>;

beforeEach(() => {
  sink = vi.fn(async function (this: HTMLMediaElement) {});
  proto.setSinkId = sink as unknown as (id: string) => Promise<void>;
});
afterEach(unsetSink);

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

it('points the call audio already there, and audio added later, at the chosen speaker', async () => {
  const container = document.createElement('div');
  container.innerHTML = '<div id="grid"><audio></audio><video></video></div>';
  const stop = routeToSpeaker(container, 'headphones-1');
  expect(sink).toHaveBeenCalledTimes(1);
  expect(sink).toHaveBeenLastCalledWith('headphones-1');
  const later = document.createElement('audio');
  container.querySelector('#grid')!.appendChild(later);
  await flush();
  expect(sink).toHaveBeenCalledTimes(2);
  expect(sink.mock.contexts[1]).toBe(later);
  stop();
  container.querySelector('#grid')!.appendChild(document.createElement('audio'));
  await flush();
  expect(sink).toHaveBeenCalledTimes(2);
});

it('leaves the system default alone, and does nothing where the browser cannot choose a speaker', async () => {
  const container = document.createElement('div');
  container.innerHTML = '<audio></audio>';
  routeToSpeaker(container, '')();
  expect(sink).not.toHaveBeenCalled();
  unsetSink();
  routeToSpeaker(container, 'headphones-1')();
  expect(sink).not.toHaveBeenCalled();
});
