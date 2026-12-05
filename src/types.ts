export type Applicant = {
  id: string;
  name: string;
  photoUrl?: string;
  districtPreferences: string[];
  accessibility?: "ground-floor" | "scribe" | "both";
  applicationTime: string;
  dateOfBirth: string;
  paid: boolean;
};

export type Centre = {
  id: string;
  district: string;
  seats: number;
  groundFloorSeats: number;
  scribeSeats: number;
};

export type Seat = {
  applicantId: string;
  centreId: string;
  shift: number;
  version: number;
  valid: boolean;
};

export type Sheet = {
  id: string;
  applicantId: string;
  shift: number;
  answers: number[];
  status: "pending" | "scored" | "manual-review" | "absent" | "corrupt";
  uploadKey: string;
  imageUrl?: string;
};

export type AnswerKey = {
  id: string;
  version: number;
  shift: number;
  answers: (number[] | null)[];
};
