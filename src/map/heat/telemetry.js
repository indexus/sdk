// What the heat worker tells the main thread about its network: peers (and a
// wider table worth a second read), request activity batched per 200 ms so a
// drill is not one render per /blocks, and read stats once a second.

const ACTIVITY_FLUSH_MS = 200;
const ACTIVITY_BATCH_MAX = 64;

function routingKey(network) {
  try {
    return network.routingKeyHash();
  } catch {
    return null;
  }
}

/**
 * @param {object} network
 * @param {{post: Function, visible: () => boolean, onWider: () => void}} hooks
 *   onWider: the peer table grew
 */
export function watchNetwork(network, { post, visible, onWider }) {
  let activity = [];
  let activityTimer = null;
  let statsTimer = null;
  let peerCount = network.listPeers().length;

  const publishPeers = (peers) =>
    post({ type: "NETWORK_PEERS", payload: { peers, routingKey: routingKey(network) } });

  const onActivity = (event) => {
    if (!visible()) return;
    activity.push(event);
    if (activity.length > ACTIVITY_BATCH_MAX) activity.shift();
    if (activityTimer !== null) return;
    activityTimer = setTimeout(() => {
      activityTimer = null;
      const events = activity;
      activity = [];
      if (events.length === 0) return;
      post({ type: "NETWORK_ACTIVITY", payload: { events, latest: events.at(-1) } });
    }, ACTIVITY_FLUSH_MS);
  };
  const onPeers = (peers) => {
    const list = Array.isArray(peers) ? peers : [];
    publishPeers(list);
    if (list.length > peerCount) onWider();
    peerCount = list.length;
  };
  const onStats = (stats) => {
    if (visible()) post({ type: "NETWORK_STATS", payload: stats });
  };
  const listening = [
    network.on("activity", onActivity),
    network.on("peers", onPeers),
    network.on("stats", onStats),
  ];

  return {
    /** After whenReady: the table the session starts with. */
    ready() {
      const peers = network.listPeers();
      peerCount = peers.length;
      publishPeers(peers);
    },

    /** Stats flow while the map is visible. */
    update() {
      clearInterval(statsTimer);
      statsTimer = null;
      if (!visible()) {
        clearTimeout(activityTimer);
        activityTimer = null;
        activity = [];
        return;
      }
      const publish = () => post({ type: "NETWORK_STATS", payload: network.stats() });
      publish();
      statsTimer = setInterval(publish, 1000);
    },

    stop() {
      clearTimeout(activityTimer);
      clearInterval(statsTimer);
      for (const stop of listening) stop();
    },
  };
}
