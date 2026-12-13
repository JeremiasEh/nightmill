import type { TicketView } from "@nightmill/server/api";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ApiError, actOn, sessionQuery, type TicketAction, ticketQuery } from "./api.js";

type Tickets = { tickets: TicketView[]; more: boolean };

/** Acts on a ticket, and shows the result everywhere without waiting for the next request. */
export function useTicketAction(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (action: TicketAction) => actOn(id, action),
    onSuccess: async (ticket) => {
      const lists = { queryKey: ["tickets"] };
      const single = ticketQuery(id);
      // Answers under way may still show the ticket as it was.
      await Promise.all([client.cancelQueries(lists), client.cancelQueries(single)]);
      client.setQueryData(single.queryKey, ticket);
      client.setQueriesData<Tickets>(
        lists,
        (list) =>
          list && { ...list, tickets: list.tickets.map((old) => (old.id === id ? ticket : old)) },
      );
      void client.invalidateQueries(lists);
    },
    onError: (error) => {
      if (error instanceof ApiError && error.status === 401) {
        client.setQueryData(sessionQuery.queryKey, null);
      } else {
        // Most likely the ticket has moved on.
        void client.invalidateQueries({ queryKey: ["tickets"] });
        void client.invalidateQueries(ticketQuery(id));
      }
    },
  });
}
