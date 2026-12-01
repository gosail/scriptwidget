// Experimental fixture, not an installable package.
let count=0;
const draw=()=>$render(
  <vstack frame="max" padding="16" spacing="12">
    <text font="title">Counter</text>
    <text>{count}</text>
    <button onClick={()=>{count++;draw()}}>Add</button>
    <button onClick={()=>{count=0;draw()}}>Reset</button>
    <text>{$ui.getPath()}</text>
  </vstack>
);
draw();
