export type Role = "STUDENT" | "COMMUNITY" | "ADMIN";

export interface StudentProfile {
  collegeName: string;
  department: string;
  semester: number;
  studentId: string;
}

export interface User {
  id: string;
  name: string;
  email: string;
  role: Role;
  points: number;
}

export interface SDG {
  id: number;
  code: string;
  title: string;
  shortDescription: string;
  description?: string;
  color?: string;
  category: "People" | "Prosperity" | "Planet" | "Peace" | "Partnership";
  targetCount: number;
}
