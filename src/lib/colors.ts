// Member colors, tuned to stay readable on the dark space background.
// The server stores each person's color as an index into this list. 0-6 are the
// original rainbow, so older messages keep the color they always had.
// A newcomer gets a random color nobody in the room is using; anyone can pick their own.
export const PALETTE: { hex: string; name: string }[] = [
  { hex: "#ff6b6b", name: "Red" },
  { hex: "#ffa94d", name: "Orange" },
  { hex: "#ffe066", name: "Yellow" },
  { hex: "#69db7c", name: "Green" },
  { hex: "#4dabf7", name: "Blue" },
  { hex: "#8c7cff", name: "Indigo" },
  { hex: "#e599f7", name: "Violet" },
  { hex: "#f783ac", name: "Pink" },
  { hex: "#38d9a9", name: "Teal" },
  { hex: "#66d9e8", name: "Cyan" },
  { hex: "#a9e34b", name: "Lime" },
  { hex: "#a5d8ff", name: "Sky" },
  { hex: "#c8b6ff", name: "Lavender" },
  { hex: "#ffc9a0", name: "Peach" },
  { hex: "#b2f2bb", name: "Mint" },
  { hex: "#dee2e6", name: "Silver" },
];

const n = PALETTE.length;
export const colorFor = (index: number) => PALETTE[((index % n) + n) % n].hex;
export const colorName = (index: number) => PALETTE[((index % n) + n) % n].name;
