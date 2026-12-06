import { mutationOptions, type QueryClient } from "@tanstack/react-query";
import { type ClientRequestBody, client } from "@/lib/client";
import { passwordKeys, type SignInRequest } from "./queries";

const FALLBACK = "The sign-in could not be completed";

const invalidate = (queryClient: QueryClient) =>
  queryClient.invalidateQueries({ queryKey: passwordKeys.all });

const path = (id: string, action: string) =>
  `/api/sign-in-requests/${encodeURIComponent(id)}/${action}`;

async function post(id: string, action: string, body?: ClientRequestBody) {
  return (await client(path(id, action), {
    method: "POST",
    ...(body === undefined ? {} : { body }),
    fallback: FALLBACK,
  }).then((response) => response.json())) as SignInRequest;
}

/** The credential goes in the request body and nowhere else: not state, not the cache, not a log. */
export type SignInSubmission = {
  username?: string;
  password: string;
  code?: string;
  save?: boolean;
};

export function submitSignInMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (variables: { id: string; input: SignInSubmission }) =>
      post(variables.id, "submit", variables.input),
    onSettled: () => invalidate(queryClient),
  });
}

/** Choosing a saved login in the form is the owner's confirmation to use it for this sign-in. */
export function confirmSavedLoginMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (variables: { id: string; loginId: string; code?: string }) =>
      post(variables.id, "use-saved", {
        loginId: variables.loginId,
        ...(variables.code ? { code: variables.code } : {}),
      }),
    onSettled: () => invalidate(queryClient),
  });
}

export function takeOverSignInMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (id: string) => post(id, "take-over"),
    onSuccess: () => invalidate(queryClient),
  });
}

export function finishSignInMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (id: string) => post(id, "finish"),
    onSuccess: () => invalidate(queryClient),
  });
}

export function cancelSignInMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: (id: string) => post(id, "cancel"),
    onSuccess: () => invalidate(queryClient),
  });
}

export function deleteSavedLoginMutationOptions(queryClient: QueryClient) {
  return mutationOptions({
    mutationFn: async (loginId: string) => {
      await client(`/api/passwords/${encodeURIComponent(loginId)}`, {
        method: "DELETE",
        fallback: "无法删除该密码",
      });
    },
    onSuccess: () => invalidate(queryClient),
  });
}
