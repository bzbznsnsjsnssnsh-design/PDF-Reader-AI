import { Switch, Route, Router as WouterRouter } from "wouter";
import VideoCreator from "@/pages/VideoCreator";

function App() {
  return (
    <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, "")}>
      <Switch>
        <Route path="/" component={VideoCreator} />
        <Route path="*" component={VideoCreator} />
      </Switch>
    </WouterRouter>
  );
}

export default App;
