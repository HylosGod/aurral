import { useQuery } from "@tanstack/react-query";
import { parseResponse, type InferRequestType, type InferResponseType } from "hono/client";
import { usersClient } from "../../../utils/api/clients/users.ts";
import { queryClient, queryKeys } from "../../../queryClient.ts";

export type SettingsUser = InferResponseType<typeof usersClient.$get, 200>[number];
type NewUser = InferRequestType<typeof usersClient.$post>["json"];
type UserUpdate = InferRequestType<(typeof usersClient)[":id"]["$patch"]>["json"];

export const refreshUsers = () => queryClient.invalidateQueries({ queryKey: queryKeys.users });

export const useSettingsUsers = () =>
  useQuery({
    queryKey: queryKeys.users,
    queryFn: ({ signal }) => parseResponse(usersClient.$get({}, { init: { signal } })),
    staleTime: 30_000,
  });

export async function createUser(json: NewUser) {
  await parseResponse(usersClient.$post({ json }));
  void refreshUsers();
}

export async function updateUser(id: number, json: UserUpdate) {
  await parseResponse(usersClient[":id"].$patch({ param: { id: String(id) }, json }));
  void refreshUsers();
}

export async function deleteUser(id: number) {
  await parseResponse(usersClient[":id"].$delete({ param: { id: String(id) } }));
  void refreshUsers();
}

/** Admin password reset: sets a temporary password (mailed to the user's
 *  address when possible) and forces a new one on their next sign-in. */
export async function resetUserPassword(id: number) {
  const result = await parseResponse(
    usersClient[":id"]["reset-password"].$post({ param: { id: String(id) } }),
  );
  void refreshUsers();
  return result;
}

export type RegistrationRequest = InferResponseType<
  (typeof usersClient)["registration-requests"]["$get"],
  200
>["requests"][number];

export const REGISTRATION_REQUESTS_KEY = ["users", "registration-requests"] as const;

export const useRegistrationRequests = () =>
  useQuery({
    queryKey: REGISTRATION_REQUESTS_KEY,
    queryFn: ({ signal }) =>
      parseResponse(usersClient["registration-requests"].$get({}, { init: { signal } })),
    staleTime: 15_000,
  });

export async function decideRegistrationRequest(id: number, approve: boolean) {
  if (approve) {
    await parseResponse(
      usersClient["registration-requests"][":id"].approve.$post({ param: { id: String(id) } }),
    );
    void refreshUsers();
  } else {
    await parseResponse(
      usersClient["registration-requests"][":id"].deny.$post({ param: { id: String(id) } }),
    );
  }
  void queryClient.invalidateQueries({ queryKey: REGISTRATION_REQUESTS_KEY });
}
