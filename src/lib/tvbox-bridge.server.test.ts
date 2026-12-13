import { parseTVBoxBridgeAggregateEvents } from './tvbox-bridge.server';

describe('parseTVBoxBridgeAggregateEvents', () => {
  it('parses source and done events while ignoring comments', () => {
    const raw = [
      ': heartbeat',
      'event: message',
      'data: {"event":"start","total":2}',
      '',
      'data: {"event":"source","site":{"key":"site-a","name":"A"},"list":[{"id":"1","name":"One"}]}',
      '',
      'data: {"event":"source","site":{"key":"site-b","name":"B"},"list":[]}',
      '',
      'data: {"event":"done","count":1,"failed":1,"timedOut":0}',
      '',
    ].join('\n');

    expect(parseTVBoxBridgeAggregateEvents(raw)).toEqual([
      { event: 'start', total: 2 },
      {
        event: 'source',
        site: { key: 'site-a', name: 'A' },
        list: [{ id: '1', name: 'One' }],
      },
      {
        event: 'source',
        site: { key: 'site-b', name: 'B' },
        list: [],
      },
      { event: 'done', count: 1, failed: 1, timedOut: 0 },
    ]);
  });

  it('supports a final event without a trailing blank line', () => {
    expect(
      parseTVBoxBridgeAggregateEvents(
        'data: {"event":"done","count":2,"failed":0,"timedOut":0}'
      )
    ).toEqual([{ event: 'done', count: 2, failed: 0, timedOut: 0 }]);
  });

  it('ignores malformed events without dropping valid neighbors', () => {
    const raw = [
      'data: {"event":"start","total":1}',
      '',
      'data: {broken',
      '',
      'data: {"event":"done","count":1,"failed":0,"timedOut":0}',
      '',
    ].join('\n');

    expect(parseTVBoxBridgeAggregateEvents(raw)).toEqual([
      { event: 'start', total: 1 },
      { event: 'done', count: 1, failed: 0, timedOut: 0 },
    ]);
  });
});
