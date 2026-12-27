import { pool } from "./db";

export type Employee = {
  user_id: string;
  org_id: string;
  role: "head" | "admin" | "member";
  name: string;
  email: string;
  suspended_at?: string | null;
  leader_id: string | null;
};

export async function findEmployee(userId: string): Promise<Employee | null> {
  const { rows } = await pool.query<Employee>(
    "select user_id,org_id,role,name,email,leader_id from mori_private.employees where user_id=$1 and suspended_at is null", [userId],
  );
  return rows[0] ?? null;
}
