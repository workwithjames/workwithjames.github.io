// Merge two clear fragmented MP4s without re-encoding. Only accept one
// self-contained track per file, with data addressed relative to its moof.
// All offsets and lengths are verified before changing any track references.
function check(ok) {
  if (!ok) throw new Error('incompatible');
}

function boxes(bytes, skip = 0) {
  const list = [];
  for (let i = skip; i < bytes.byteLength;) {
    check(list.length < 20000 && i + 8 <= bytes.length);
    const length = new DataView(bytes.buffer, bytes.byteOffset + i, 4).getUint32(0);
    check(length >= 8 && i + length <= bytes.length);
    const data = bytes.subarray(i, i + length);
    list.push({
      type: String.fromCharCode(...data.subarray(4,8)),
      data, view: new DataView(data.buffer, data.byteOffset, data.byteLength),
    });
    i += length;
  }
  return list;
}

function one(list, name) {
  const found = list.filter(b => b.type === name);
  check(found.length === 1);
  return found[0];
}

function wrap(type, children) {
  const header = new Uint8Array(8);
  new DataView(header.buffer).setUint32(0, 8 + children.reduce((n, item) => n + item.size, 0));
  header.set(new TextEncoder().encode(type), 4);
  return new Blob([header, ...children]);
}

function idOffset(box) {
  check(box.data[8] === 0 || box.data[8] === 1);
  return box.data[8] === 1 ? 28 : 20;
}

function readTrack(bytes, type, id) {
  const top = boxes(bytes);
  const movie = boxes(one(top, 'moov').data, 8);
  const track = one(movie, 'trak');
  const parts = boxes(track.data, 8);
  const media = boxes(one(parts, 'mdia').data, 8);
  check(String.fromCharCode(...one(media, 'hdlr').data.subarray(16, 20)) === type);
  check(!movie.some(b => b.type === 'pssh') && !parts.some(b => b.type === 'tref'));
  const info = boxes(one(media, 'minf').data, 8);
  const table = boxes(one(info, 'stbl').data, 8);
  const sample = boxes(one(table, 'stsd').data, 16);
  check(sample.length === 1 && sample[0].type === (type === 'vide' ? 'avc1' : 'mp4a'));
  const mvhd = one(movie, 'mvhd');
  const movieScale = mvhd.view.getUint32(idOffset(mvhd));
  const mdhd = one(media, 'mdhd');
  const scale = mdhd.view.getUint32(idOffset(mdhd));
  check(scale > 0 && movieScale > 0);
  const tkhd = one(parts, 'tkhd');
  const trex = one(boxes(one(movie, 'mvex').data, 8), 'trex');
  const originalId = tkhd.view.getUint32(idOffset(tkhd));
  check(trex.view.getUint32(12) === originalId);
  tkhd.view.setUint32(idOffset(tkhd), id);
  trex.view.setUint32(12, id);

  const segments = [];
  for (let i = 0; i < top.length; i++) {
    if (top[i].type !== 'moof') continue;
    check(top[i+1]?.type === 'mdat');
    const fragment = boxes(top[i].data, 8);
    const traf = boxes(one(fragment, 'traf').data, 8);
    const header = one(traf, 'tfhd');
    const flags = header.view.getUint32(8);
    check(!(flags & 1) && header.view.getUint32(12) === originalId);
    check(traf.some(b => b.type === 'trun') && !traf.some(b => ['senc','saio'].includes(b.type)));
    // A single traf with no explicit base is relative to the enclosing moof.
    header.view.setUint32(8, flags | 0x020000);
    header.view.setUint32(12, id);
    const tfdt = one(traf, 'tfdt');
    const ticks = tfdt.data[8] === 1 ? Number(tfdt.view.getBigUint64(12)) : tfdt.view.getUint32(12);
    check(Number.isSafeInteger(ticks));
    segments.push({ time: ticks / scale, counter: one(fragment, 'mfhd').view,
      data: bytes.subarray(top[i].data.byteOffset - bytes.byteOffset,
        top[i+1].data.byteOffset + top[i+1].data.length - bytes.byteOffset) });
  }
  check(segments.length && segments.length === top.filter(b => b.type === 'mdat').length);
  return { ftyp: one(top,'ftyp'), mvhd, movieScale, track, tkhd, trex, segments,
    hasEdits: parts.some(b => b.type === 'edts') };
}

export function joinTracks(bytes, split) {
  check(Number.isInteger(split) && split > 0 && split < bytes.length);
  const video = readTrack(bytes.subarray(0, split), 'vide', 1);
  const audio = readTrack(bytes.subarray(split), 'soun', 2);
  if (video.movieScale !== audio.movieScale) {
    check(!audio.hasEdits);
    const offset = idOffset(audio.tkhd) + 8;
    const wide = audio.tkhd.data[8] === 1;
    const duration = wide ? Number(audio.tkhd.view.getBigUint64(offset)) : audio.tkhd.view.getUint32(offset);
    const adjusted = Math.round(duration * video.movieScale / audio.movieScale);
    check(Number.isSafeInteger(adjusted));
    if (wide) audio.tkhd.view.setBigUint64(offset, BigInt(adjusted));
    else {
      check(adjusted <= 0xffffffff);
      audio.tkhd.view.setUint32(offset, adjusted);
    }
  }
  video.mvhd.view.setUint32(video.mvhd.data.length - 4, 3);
  const mvex = wrap('mvex', [new Blob([video.trex.data, audio.trex.data])]);
  const moov = wrap('moov', [new Blob([video.mvhd.data, video.track.data, audio.track.data]), mvex]);
  const sorted = [...video.segments, ...audio.segments].sort((a,b) => a.time - b.time);
  const output = [video.ftyp.data, moov];
  sorted.forEach(({ counter, data }, i) => {
    counter.setUint32(12, i + 1);
    output.push(data);
  });
  return new Blob(output, { type: 'video/mp4' });
}
