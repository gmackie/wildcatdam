// All coordinates are in the same 400 × 280 viewBox. Only numeric process data
// controls the drawings, so scenario names never become SVG markup.
function reservoir(values) {
  const gates = [1, 2, 3].map((door, index) => {
    const open = values[`door_${door}.state`];
    return `<g transform="translate(${102 + 77 * index},0)">
      <path d="M0 146h45l10 72H-10Z" fill="#445d82"/>
      <rect x="3" y="146" width="39" height="60" fill="#203f63"/>
      <path d="M-5 214 4 176h37l9 38" fill="#91a7be"/>
      <path d="M4 154h37v${open ? 8 : 46}H4Z" fill="#57779a"/>
      <path d="M5 156h35" stroke="#9bbcd2" stroke-width="3"/>
      ${open ? `<path d="M4 166q-1 20-18 56h73q-17-35-18-56Z" fill="#c7f5ff"/>
        <path d="M11 166 2 211m26-43 4 29m-13-7-4 23" stroke="#fff" stroke-width="4" stroke-linecap="round"/>
        <path d="M-23 224q6-14 20-8 5-13 19-4 14-18 24-2 19-6 20 8 7-2 11 6Z" fill="#fff"/>` : ""}
      <path d="M1 130v-13h43v13M22 130v-13" fill="none" stroke="#355777" stroke-width="3"/>
      <path d="M-2 115h49" stroke="#436985" stroke-width="4"/>
    </g>`;
  }).join("");
  const tree = (x, y, scale) => `<path transform="translate(${x} ${y}) scale(${scale})" d="m0 0 8 21h-4l9 17H7l10 20H-17l10-20h-6l9-17h-4Z"/>`;
  return `
    <rect width="400" height="280" fill="#cee8ff"/>
    <circle cx="298" cy="59" r="30" fill="#fff6d5"/>
    <path d="M-10 96 49 39l39 31 62-55 42 42 14-7 54 51 89-66 62 56v65H-10" fill="#92b8dd"/>
    <path d="m93 65 57-50 42 42-29-15 5 17-22-16-15 14 3-14Zm223-5 33-25 24 22-26-9-14 14 1-9Z" fill="#f3faff"/>
    <path d="M-10 53Q73 64 193 118H-10M410 50Q294 71 228 118h182" fill="#6295bc"/>
    <path d="M0 101h400v119H0" fill="#469fc5"/>
    <path d="M82 107h90m67 0h52m-152 6h41m54 6h27" stroke="#95d7e8" stroke-width="2"/>
    <path d="M0 71q69 13 111 74L73 243H0M400 65q-55 14-114 85l35 90h79" fill="#35788a"/>
    <g fill="#235b72">${tree(17, 46, 1.8)}${tree(47, 80, 1.2)}${tree(70, 100, .75)}${tree(355, 72, 1.25)}${tree(382, 45, 1.75)}</g>
    <path d="M70 134h262l76 98H-5" fill="#a8bdd1"/>
    <path d="M75 138h250l37 83H38" fill="#d4e1ea"/>
    <path d="m82 143-25 76h21l15-76zm69 0-7 76h18l-3-76zm77 0 2 76h18l-13-76zm78 0 17 76h20l-26-76Z" fill="#b0c4d5"/>
    <path d="M69 133h264" stroke="#577491" stroke-width="15"/>
    <path d="M64 128h273" stroke="#f7fbfc" stroke-width="5"/>
    <path d="M0 209h400v72H0" fill="#4dbbd5"/>
    <path d="M0 226h400v60H0" fill="#359ec7"/>
    ${gates}
    <path d="M29 231h62m35 13h61m-22-12h59m104 4h51m-130 11h43M116 221h38m90 6h34M59 261h90m171-3h31m-168 10h46" stroke="#9cdeef" stroke-width="3" stroke-linecap="round"/>
    <path d="M0 124q45 27 61 103L0 240m400-116q-46 35-62 104l62 19" fill="#294f6a"/>
    <g fill="#194361">${tree(3, 109, 2.45)}${tree(31, 166, 1.45)}${tree(398, 110, 2.3)}${tree(370, 159, 1.4)}</g>
    <path d="M-4 228q64 6 122 56H-4Zm408 8q-65 3-110 48h110" fill="#327b79"/>
    <path d="M220 29q6 0 9 5 4-6 11-5m7 15q5-1 8 4 2-4 9-5" stroke="#355d80" fill="none" stroke-width="1.8"/>`;
}

function cooler(values) {
  return `<rect x="105" y="31" width="190" height="218" rx="10" fill="#486a98"/>
    <rect x="118" y="44" width="164" height="191" rx="5" fill="#a7dffe"/>
    <path d="M118 182h164v53H118z" fill="#789dc0"/>
    <path d="M130 179v-43h54v43zm68 0v-43h55v43z" fill="#d8ae80"/>
    <rect x="122" y="48" width="${values.door_open ? 15 : 156}" height="180" rx="4" fill="#91b8dc"/>
    <path d="M200 77v107m-46-80 92 53m0-53-92 53m31-68 15 14 15-14m-30 83 15-14 15 14m-62-49 20-6-5-20m74 41-19 5 5 20m14-40-19-6 5-20m-75 41 20 5-5 20" stroke="white" stroke-width="5" fill="none" stroke-linecap="round"/>
    <circle cx="265" cy="58" r="6" fill="${values.compressor ? "#00c399" : "#486a98"}"/>`;
}

function filler(values) {
  const height = Math.min(102, 102 * values.volume / Math.max(1, values.target_ml));
  return `<path d="M0 215h400v33H0" fill="#43648b"/>
    <path d="M0 211h400" stroke="#7695b5" stroke-width="7"/>
    ${Array.from({length: 9}, (_, i) => `<circle cx="${i * 50}" cy="231" r="10" fill="#b5cde3"/>`).join("")}
    <path d="M175 11h50v43l-15 15h-20l-15-15Z" fill="#45658f"/>
    ${values.filling ? '<path d="M200 69V201" stroke="#55b6e8" stroke-width="7"/>' : ""}
    <path d="M181 84h38v29l26 30v65h-90v-65l26-30Z" fill="#ffffff50" stroke="#4b8db1" stroke-width="5"/>
    <clipPath id="bottle"><path d="M184 84h32v30l26 31v60h-84v-60l26-31Z"/></clipPath>
    <rect x="155" y="${205 - height}" width="90" height="${height}" clip-path="url(#bottle)" fill="#299dda"/>`;
}

export function plant(model, values) {
  const draw = { dam: reservoir, cooler, filler }[model];
  return draw ? `<svg viewBox="0 0 400 280" preserveAspectRatio="xMidYMid slice" aria-hidden="true">${draw(values)}</svg>` : "";
}
