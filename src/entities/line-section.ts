// A stretch of a train's route on which it runs under a line number of a
// regional integrated transport system, e.g. "S50" of "IDS BK". The number
// means something only inside that system's territory, so a train has it on
// part of its route, may have none, and may change it on the way.
export type LineSection = Readonly<{
  line: string;
  network: string;
  fromStopId: string;
  toStopId: string;
  fromSequence: number;
  toSequence: number;
}>;
