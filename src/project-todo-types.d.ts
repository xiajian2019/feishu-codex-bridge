export interface ProjectTodo {
  id: string;
  text: string;
  version: number;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export interface ProjectTodoList {
  root: string;
  items: ProjectTodo[];
}
