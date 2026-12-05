export type AccessRole = "candidate" | "controller" | "finance" | "department";

export type Applicant = {
  id: string;
  name: string;
  phone?: string;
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

export type AdmitCard = {
  applicantId: string;
  version: number;
  status: "generating" | "ready" | "invalid" | "failed";
  pdfUrl?: string;
};
