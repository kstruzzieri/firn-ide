import { InputQueue } from './inputQueue';

it('sends input added immediately after an empty handover', async () => {
  const send = jest.fn().mockResolvedValue(undefined);
  const queue = new InputQueue(send, false);
  queue.release([]);
  queue.add({ text: 'a' });

  await Promise.resolve();
  expect(send.mock.calls).toEqual([[{ text: 'a' }]]);
});

it('sends a reply queued between the last write and its cleanup without another keypress', async () => {
  let finish!: () => void;
  const write = new Promise<void>((resolve) => (finish = resolve));
  const send = jest.fn().mockReturnValueOnce(write).mockResolvedValue(undefined);
  const queue = new InputQueue(send, true);
  queue.add({ text: 'a' });
  finish();
  await Promise.resolve();
  queue.add({ bytes: 'Yg==' });

  await Promise.resolve();
  expect(send.mock.calls).toEqual([[{ text: 'a' }], [{ bytes: 'Yg==' }]]);
});
